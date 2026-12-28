/* Any copyright is dedicated to the Public Domain.
https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ProfileExporter } = ChromeUtils.importESModule(
  "resource:///modules/profiles/ProfileExporter.sys.mjs"
);

let gExportRoot;
let gOpenConnection;

function relativeParts(dir) {
  return dir.getRelativePath(gDataHome).split("/");
}

add_setup(async function () {
  await initSelectableProfileService();

  gExportRoot = gProfD.clone();
  gExportRoot.append("exports");
  gExportRoot.create(Ci.nsIFile.DIRECTORY_TYPE, 0o700);

  registerCleanupFunction(() => gOpenConnection?.close());
});

add_task(async function test_export_all() {
  const SelectableProfileService = getSelectableProfileService();
  let other = await createTestProfile({ name: "Other" });
  let otherDir = await other.rootDir;
  let currentDir = getProfileService().currentProfile.rootDir;

  await IOUtils.writeUTF8(PathUtils.join(otherDir.path, "logins.json"), "{}");
  await IOUtils.writeUTF8(PathUtils.join(otherDir.path, "bad.sqlite"), "text");
  await IOUtils.writeUTF8(PathUtils.join(otherDir.path, "parent.lock"), "");
  await IOUtils.makeDirectory(PathUtils.join(otherDir.path, "cache2"));
  await IOUtils.makeDirectory(PathUtils.join(otherDir.path, "storage", "a"), {
    createAncestors: true,
  });
  await IOUtils.writeUTF8(
    PathUtils.join(otherDir.path, "storage", "a", "data"),
    "nested"
  );

  // Leave the connection open so that the row is only in the write-ahead log.
  gOpenConnection = await lazy.Sqlite.openConnection({
    path: PathUtils.join(currentDir.path, "live.sqlite"),
  });
  await gOpenConnection.execute("PRAGMA journal_mode = WAL");
  await gOpenConnection.execute("CREATE TABLE t (v TEXT)");
  await gOpenConnection.execute("INSERT INTO t VALUES ('in the log')");

  let { path, exported, skipped } = await ProfileExporter.exportAll(
    gExportRoot.path
  );
  Assert.equal(
    exported,
    getProfileService().profileCount + 1,
    "Should have exported the toolkit profiles and the other group profile"
  );
  Assert.deepEqual(skipped, [], "Should not have skipped any profiles");

  let otherPath = PathUtils.join(path, ...relativeParts(otherDir));
  Assert.equal(
    await IOUtils.readUTF8(PathUtils.join(otherPath, "logins.json")),
    "{}",
    "Should include saved logins"
  );
  Assert.equal(
    await IOUtils.readUTF8(PathUtils.join(otherPath, "storage", "a", "data")),
    "nested",
    "Should include nested files"
  );
  Assert.equal(
    await IOUtils.readUTF8(PathUtils.join(otherPath, "bad.sqlite")),
    "text",
    "Should keep files that are not readable as a database"
  );
  for (let name of ["parent.lock", "cache2"]) {
    Assert.ok(
      !(await IOUtils.exists(PathUtils.join(otherPath, name))),
      `Should not include ${name}`
    );
  }

  let currentPath = PathUtils.join(path, ...relativeParts(currentDir));
  let live = await lazy.Sqlite.openConnection({
    path: PathUtils.join(currentPath, "live.sqlite"),
  });
  let rows = await live.execute("SELECT v FROM t");
  await live.close();
  Assert.deepEqual(
    rows.map(row => row.getResultByName("v")),
    ["in the log"],
    "Should include changes from the write-ahead log"
  );

  Assert.ok(
    await IOUtils.exists(PathUtils.join(path, "profiles.ini")),
    "Should include profiles.ini"
  );
  let group = await lazy.Sqlite.openConnection({
    path: PathUtils.join(
      path,
      "Profile Groups",
      `${SelectableProfileService.storeID}.sqlite`
    ),
  });
  rows = await group.execute("SELECT name FROM Profiles");
  await group.close();
  Assert.equal(rows.length, 2, "Should include the profile group");

  let second = await ProfileExporter.exportAll(gExportRoot.path);
  Assert.notEqual(second.path, path, "Should not reuse an existing folder");
});

add_task(async function test_export_skips_missing_profile() {
  let missing = await createTestProfile({ name: "Missing" });
  let missingDir = await missing.rootDir;
  await IOUtils.remove(missingDir.path, { recursive: true });

  let { skipped } = await ProfileExporter.exportAll(gExportRoot.path);
  Assert.deepEqual(skipped, [missingDir.path], "Should report the profile");
});

add_task(async function test_export_into_data_directory() {
  let before = await IOUtils.getChildren(gDataHome.path);
  await Assert.rejects(
    ProfileExporter.exportAll(gDataHome.path),
    /Cannot export into the user data directory/,
    "Should refuse to export into the data directory"
  );
  Assert.deepEqual(
    (await IOUtils.getChildren(gDataHome.path)).sort(),
    before.sort(),
    "Should not have created anything"
  );
});
