/* Any copyright is dedicated to the Public Domain.
https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

function toForeignPath(path) {
  return AppConstants.platform == "win"
    ? path.replaceAll("\\", "/")
    : path.replaceAll("/", "\\");
}

async function insertRow(db, path, name) {
  await db.execute(
    `INSERT INTO Profiles VALUES (NULL, :path, :name, "book", "default", "", "");`,
    { path, name }
  );
}

// Simulates copying the data directory from another operating system, where the
// database was written using the other platform's path separators.
add_task(async function test_cross_platform_profile_path() {
  // On some platforms the harness places profiles directly in the data
  // directory. Use a subdirectory so that the paths include a separator.
  let profileDir = gDataHome.clone();
  profileDir.append("Profiles");
  profileDir.append("current.default");
  profileDir.create(Ci.nsIFile.DIRECTORY_TYPE, 0o700);
  writeProfilesIni({
    profiles: [{ name: "default", path: "Profiles/current.default" }],
    installs: {
      [xreDirProvider.getInstallHash()]: { default: "Profiles/current.default" },
    },
  });

  startProfileService();

  const SelectableProfileService = getSelectableProfileService();
  const ProfilesDatastoreService = getProfilesDatastoreService();

  await ProfilesDatastoreService.init();
  let db = await ProfilesDatastoreService.getConnection();

  let toolkitProfile = getProfileService().currentProfile;
  let currentPath = getRelativeProfilePath(toolkitProfile.rootDir);

  let otherDir = toolkitProfile.rootDir.clone();
  otherDir.leafName = "other.Profile 1";
  otherDir.create(Ci.nsIFile.DIRECTORY_TYPE, 0o700);
  let otherPath = getRelativeProfilePath(otherDir);

  let duplicateDir = toolkitProfile.rootDir.clone();
  duplicateDir.leafName = "duplicate";
  let duplicatePath = getRelativeProfilePath(duplicateDir);

  Assert.notEqual(
    toForeignPath(currentPath),
    currentPath,
    "The foreign path should differ from the native one"
  );

  await insertRow(db, toForeignPath(currentPath), "Current");
  await insertRow(db, toForeignPath(otherPath), "Other");
  await insertRow(db, toForeignPath(duplicatePath), "Stale duplicate");
  await insertRow(db, duplicatePath, "Native duplicate");

  toolkitProfile.storeID = await ProfilesDatastoreService.storeID;
  Services.prefs.setBoolPref("browser.profiles.enabled", true);
  Services.prefs.setBoolPref("browser.profiles.created", true);
  await SelectableProfileService.init();

  Assert.equal(
    SelectableProfileService.currentProfile?.name,
    "Current",
    "Should have matched the current profile to its existing entry"
  );

  let profiles = await SelectableProfileService.getAllProfiles();
  Assert.deepEqual(
    profiles.map(p => p.name),
    ["Current", "Native duplicate", "Other"],
    "Should have kept each profile once"
  );

  let other = await SelectableProfileService.getProfileByPath(otherDir);
  Assert.equal(other?.name, "Other", "Should find the other profile by path");
  Assert.equal(other.path, otherDir.path, "Should resolve to the directory");

  let rows = await db.execute("SELECT path FROM Profiles ORDER BY name;");
  Assert.deepEqual(
    rows.map(row => row.getResultByName("path")),
    [currentPath, duplicatePath, otherPath],
    "Should have stored native paths"
  );
});

add_task(
  { skip_if: () => AppConstants.platform == "win" },
  async function test_backslash_in_directory_name() {
    const SelectableProfileService = getSelectableProfileService();
    await SelectableProfileService.uninit();

    let db = await getProfilesDatastoreService().getConnection();
    let dir = getProfileService().currentProfile.rootDir.clone();
    dir.leafName = "back\\slash";
    let path = getRelativeProfilePath(dir);
    await insertRow(db, path, "Backslash");

    await SelectableProfileService.init();

    let profile = await SelectableProfileService.getProfileByPath(dir);
    Assert.equal(profile?.name, "Backslash", "Should not alter native paths");
  }
);
