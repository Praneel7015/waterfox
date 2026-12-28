/* Any copyright is dedicated to the Public Domain.
https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ProfileExporter } = ChromeUtils.importESModule(
  "resource:///modules/profiles/ProfileExporter.sys.mjs"
);
const { ProfileImporter } = ChromeUtils.importESModule(
  "resource:///modules/profiles/ProfileImporter.sys.mjs"
);

const THEME = {
  themeId: "firefox-compact-dark@mozilla.org",
  themeFg: "rgb(1,2,3)",
  themeBg: "rgb(4,5,6)",
};

let gSourceRoot;

async function createProfileDir(parent, name) {
  let path = PathUtils.join(parent, name);
  await IOUtils.makeDirectory(path, { createAncestors: true });
  await IOUtils.writeUTF8(
    PathUtils.join(path, "prefs.js"),
    'user_pref("toolkit.profiles.storeID", "oldgroup");\n'
  );
  await IOUtils.writeUTF8(PathUtils.join(path, "logins.json"), name);
  return path;
}

async function getProfile(name) {
  let profiles = await getSelectableProfileService().getAllProfiles();
  return profiles.find(profile => profile.name == name);
}

async function checkStoreID(profile) {
  let prefs = await IOUtils.readUTF8(PathUtils.join(profile.path, "prefs.js"));
  let storeIDs = [...prefs.matchAll(/storeID", "([^"]+)"/g)];
  Assert.equal(
    storeIDs.at(-1)[1],
    getSelectableProfileService().storeID,
    "The profile should use the ID of its new group"
  );
}

async function createProfileGroup(root, storeID, profiles) {
  let groupsPath = PathUtils.join(root, "Profile Groups");
  await IOUtils.makeDirectory(groupsPath, { createAncestors: true });
  let db = await lazy.Sqlite.openConnection({
    path: PathUtils.join(groupsPath, `${storeID}.sqlite`),
  });
  await db.execute("PRAGMA journal_mode = WAL");
  await db.execute(
    "CREATE TABLE Profiles (id INTEGER PRIMARY KEY, path, name, avatar, themeId, themeFg, themeBg)"
  );
  for (let { path, name, avatar = "star" } of profiles) {
    await db.execute(
      "INSERT INTO Profiles VALUES (NULL, :path, :name, :avatar, 'default', '', '')",
      { path, name, avatar }
    );
  }
  await db.close();
}

add_setup(async function () {
  gSourceRoot = PathUtils.join(gProfD.path, "source");
  await IOUtils.makeDirectory(gSourceRoot);
});

add_task(async function test_add_in_place() {
  let parent = PathUtils.join(gDataHome.path, "Profiles");
  let workPath = await createProfileDir(parent, "abcd1234.Work");
  let otherPath = await createProfileDir(parent, "other");
  let otherGroupPath = await createProfileDir(parent, "other.group");
  let unlistedPath = await createProfileDir(parent, "abcd1234.Unlisted");
  await createProfileDir(parent, "current");

  writeProfilesIni({
    profiles: [
      { name: "default", path: "Profiles/current", default: true },
      { name: "Work profile", path: "Profiles/abcd1234.Work" },
      { name: "Other install", path: "Profiles/other", storeID: "live" },
    ],
    installs: {
      [xreDirProvider.getInstallHash()]: { default: "Profiles/current" },
      OTHER: { default: "Profiles/other" },
    },
  });
  await createProfileGroup(gDataHome.path, "live", [
    { path: "Profiles/other", name: "Other install" },
    { path: "Profiles/other.group", name: "Other group" },
  ]);
  await createProfileGroup(gDataHome.path, "orphan", [
    { path: "Profiles/abcd1234.Unlisted", name: "Recovered" },
  ]);
  startProfileService();
  await getProfilesDatastoreService().init();
  await getSelectableProfileService().init();

  let { imported, existing, skipped } = await ProfileImporter.importFrom(
    gDataHome.path
  );

  Assert.equal(imported, 2, "Should have added the available profiles");
  Assert.equal(existing, 1, "Should have found the current profile");
  Assert.deepEqual(
    skipped.sort(),
    [otherPath, otherGroupPath],
    "Should have skipped the profiles of another installation"
  );

  let profiles = await getSelectableProfileService().getAllProfiles();
  Assert.equal(profiles.length, 3, "Should have added the current profile");
  let profile = await getProfile("Work profile");
  Assert.equal(profile?.path, workPath, "Should not have copied the profile");
  Assert.equal(
    await IOUtils.readUTF8(PathUtils.join(workPath, "logins.json")),
    "abcd1234.Work",
    "Should have kept the files"
  );
  await checkStoreID(profile);
  Assert.equal(
    (await getProfile("Recovered"))?.path,
    unlistedPath,
    "Should have added a profile whose group is no longer used"
  );

  let ini = readProfilesIni();
  Assert.deepEqual(
    ini.profiles.map(({ name }) => name).sort(),
    ["Other install", "default"],
    "Should have moved the entry out of profiles.ini"
  );
  Assert.equal(
    ini.profiles.filter(
      ({ storeID }) => storeID == getSelectableProfileService().storeID
    ).length,
    1,
    "Only one entry should have the group's ID"
  );
});

add_task(async function test_outdated_list() {
  let service = getProfileService();
  Assert.ok(service.isListOutdated, "Creating the group updated profiles.ini");
  let count = await getSelectableProfileService().getProfileCount();
  let path = await createProfileDir(
    PathUtils.join(gDataHome.path, "Profiles"),
    "late"
  );
  service.createProfile(await IOUtils.getDirectory(path), "Late", null);

  await Assert.rejects(
    ProfileImporter.importFrom(gDataHome.path),
    /profiles.ini has changed/,
    "Should not move entries when the list can't be saved"
  );
  Assert.equal(
    await getSelectableProfileService().getProfileCount(),
    count,
    "Should not have changed the group"
  );
  Assert.equal(
    (
      await ProfileImporter.importFrom(
        PathUtils.join(gDataHome.path, "Profiles", "other.group")
      )
    ).skipped.length,
    1,
    "Should not add another group's profile when it is chosen directly"
  );
  Assert.ok(service.getProfileByName("Late"), "Should have kept the entry");
  await IOUtils.remove(path, { recursive: true });
});

add_task(async function test_export_and_import() {
  let original = await getProfile("Work profile");
  await original.setThemeAsync(THEME);
  await original.setAvatar("star");

  let { path, exported } = await ProfileExporter.exportAll(gSourceRoot);
  let result = await ProfileImporter.importFrom(path);
  Assert.equal(
    result.imported,
    exported,
    "Should import every exported profile"
  );
  Assert.deepEqual(result.skipped, [], "Should not have skipped any profiles");

  let copy = await getProfile("Work profile (2)");
  Assert.ok(copy, "Should have given the copy a unique name");
  Assert.notEqual(copy.path, original.path, "Should have copied the profile");
  Assert.deepEqual(copy.theme, THEME, "Should have restored the theme");
  Assert.equal(copy.avatar, "star", "Should have restored the avatar");
  Assert.equal(
    await IOUtils.readUTF8(PathUtils.join(copy.path, "logins.json")),
    "abcd1234.Work",
    "Should have copied the files"
  );
  await checkStoreID(copy);
});

add_task(async function test_import_from_read_only_directory() {
  let root = PathUtils.join(gSourceRoot, "readonly");
  let groupsPath = PathUtils.join(root, "Profile Groups");
  await createProfileDir(PathUtils.join(root, "Profiles"), "abcd1234.Folder");
  await createProfileGroup(root, "1234abcd", [
    { path: "Profiles/abcd1234.Folder", name: "Read-only" },
  ]);
  await IOUtils.setPermissions(groupsPath, 0o500);
  registerCleanupFunction(() => IOUtils.setPermissions(groupsPath, 0o700));

  Assert.equal((await ProfileImporter.importFrom(root)).imported, 1);
  Assert.ok(await getProfile("Read-only"), "Should have restored the name");
});

add_task(async function test_import_from_another_platform() {
  let root = PathUtils.join(gSourceRoot, "foreign");
  let dir = await createProfileDir(
    PathUtils.join(root, "Profiles"),
    "abcd1234.Profile 1"
  );
  let avatar = Services.uuid.generateUUID().toString().slice(1, -1);
  let avatarsPath = PathUtils.join(root, "Profile Groups", "avatars");
  await IOUtils.makeDirectory(avatarsPath, { createAncestors: true });
  await IOUtils.writeUTF8(PathUtils.join(avatarsPath, avatar), "image");

  await createProfileGroup(root, "1234abcd", [
    { path: "..\\outside", name: "Outside", avatar },
    { path: "Profiles\\abcd1234.Profile 1", name: "From Windows", avatar },
  ]);

  Assert.deepEqual(
    await ProfileImporter.importFrom(root),
    { imported: 1, existing: 0, skipped: [] },
    "Should have imported the profile"
  );
  let profile = await getProfile("From Windows");
  Assert.ok(profile, "Should have matched the profile to its details");
  Assert.ok(profile.hasCustomAvatar, "Should have a custom avatar");
  Assert.equal(
    await IOUtils.readUTF8(profile.getAvatarPath()),
    "image",
    "Should have copied the custom avatar"
  );

  Assert.equal(
    (await ProfileImporter.importFrom(dir)).imported,
    1,
    "Should import a single profile directory"
  );
  Assert.ok(await getProfile("Profile 1"), "Should be named after the folder");
});

add_task(async function test_no_profiles() {
  let path = PathUtils.join(gSourceRoot, "empty");
  await IOUtils.makeDirectory(path);
  Assert.deepEqual(
    await ProfileImporter.importFrom(path),
    { imported: 0, existing: 0, skipped: [] },
    "Should not find any profiles"
  );
});
