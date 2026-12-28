/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  ProfilesDatastoreService:
    "moz-src:///toolkit/profile/ProfilesDatastoreService.sys.mjs",
  SelectableProfileService:
    "resource:///modules/profiles/SelectableProfileService.sys.mjs",
  Sqlite: "resource://gre/modules/Sqlite.sys.mjs",
});

ChromeUtils.defineLazyGetter(lazy, "logConsole", () =>
  console.createInstance({ prefix: "ProfileExporter", maxLogLevel: "Warn" })
);

const PROFILE_GROUPS_DIR = "Profile Groups";
const PROFILES_INI = "profiles.ini";

// Locks, caches and crash data that are only meaningful to this installation.
const EXCLUDED_NAMES = new Set([
  ".parentlock",
  "cache2",
  "crashes",
  "lock",
  "minidumps",
  "parent.lock",
  "shader-cache",
  "startupCache",
]);

const DATABASE_REGEX = /\.(sqlite|db)$/;
const DATABASE_SIDECAR_REGEX = /\.(sqlite|db)-(wal|shm|journal)$/;

// Copy databases in a single step. A copy starts again if the database changes
// between steps, and databases in read-only directories always appear to change.
const DATABASE_PAGES_PER_STEP = 0x7fffffff;

/**
 * Exports every profile, together with the files that register them, to a
 * folder that has the same layout as the user data directory.
 */
export const ProfileExporter = {
  /**
   * @typedef {object} ExportResult
   * @property {string} path The folder that was created.
   * @property {number} exported How many profiles were exported.
   * @property {string[]} skipped Profile directories that were not exported,
   *   because they are missing or are outside of the user data directory.
   */

  /**
   * Export all profiles into a new folder. Saved passwords are included.
   *
   * @param {string} parentPath The directory to create the folder in.
   * @returns {Promise<ExportResult>}
   */
  async exportAll(parentPath) {
    let dataRoot =
      lazy.ProfilesDatastoreService.constructor.getDirectory("UAppData");
    let parentDir = await IOUtils.getFile(parentPath);
    if (dataRoot.equals(parentDir) || dataRoot.contains(parentDir)) {
      throw new Error("Cannot export into the user data directory");
    }

    Services.prefs.savePrefFile(null);

    let date = new Date().toISOString().slice(0, 10);
    let destPath = await IOUtils.createUniqueDirectory(
      parentPath,
      `${Services.appinfo.name} Profiles ${date}`,
      0o700
    );

    try {
      let exported = 0;
      let skipped = [];
      for (let dir of await this._getProfileDirs()) {
        if (!dataRoot.contains(dir) || !(await IOUtils.exists(dir.path))) {
          skipped.push(dir.path);
          continue;
        }
        let relativePath = dir.getRelativePath(dataRoot).split("/");
        await this.copyDirectory(
          dir.path,
          PathUtils.join(destPath, ...relativePath)
        );
        exported++;
      }

      let groupsPath = PathUtils.join(dataRoot.path, PROFILE_GROUPS_DIR);
      if (await IOUtils.exists(groupsPath)) {
        await this.copyDirectory(
          groupsPath,
          PathUtils.join(destPath, PROFILE_GROUPS_DIR)
        );
      }

      await IOUtils.copy(
        PathUtils.join(dataRoot.path, PROFILES_INI),
        PathUtils.join(destPath, PROFILES_INI)
      );

      return { path: destPath, exported, skipped };
    } catch (e) {
      await IOUtils.remove(destPath, { recursive: true, retryReadonly: true });
      throw e;
    }
  },

  /**
   * Profiles can be registered in profiles.ini, the profile group or both.
   *
   * @returns {Promise<nsIFile[]>}
   */
  async _getProfileDirs() {
    let dirs = new Map();
    let toolkitProfiles =
      lazy.ProfilesDatastoreService.toolkitProfileService.profiles;
    for (let { rootDir } of toolkitProfiles) {
      dirs.set(rootDir.path, rootDir);
    }
    for (let profile of await lazy.SelectableProfileService.getAllProfiles()) {
      if (!dirs.has(profile.path)) {
        dirs.set(profile.path, await IOUtils.getFile(profile.path));
      }
    }
    return [...dirs.values()];
  },

  /**
   * Copy a profile or profile groups directory that may be in use, leaving out
   * locks and caches.
   *
   * @param {string} sourcePath
   * @param {string} destPath
   */
  async copyDirectory(sourcePath, destPath) {
    await IOUtils.makeDirectory(destPath, { permissions: 0o700 });

    for (let childPath of await IOUtils.getChildren(sourcePath)) {
      let name = PathUtils.filename(childPath);
      if (EXCLUDED_NAMES.has(name) || DATABASE_SIDECAR_REGEX.test(name)) {
        continue;
      }

      let childDestPath = PathUtils.join(destPath, name);
      try {
        let { type } = await IOUtils.stat(childPath);
        if (type == "directory") {
          await this.copyDirectory(childPath, childDestPath);
        } else if (type == "regular") {
          await this._copyFile(childPath, childDestPath);
        }
      } catch (e) {
        // Temporary files can disappear while a profile is in use.
        if (await IOUtils.exists(childPath)) {
          throw e;
        }
      }
    }
  },

  async _copyFile(sourcePath, destPath) {
    if (DATABASE_REGEX.test(sourcePath)) {
      try {
        await this._copyDatabase(sourcePath, destPath);
        return;
      } catch (e) {
        // The file might be locked, read-only or not a database, so copy it
        // as it is instead.
        lazy.logConsole.warn(`Copying ${sourcePath} without SQLite`, e);
        await IOUtils.remove(destPath);
        for (let suffix of ["-wal", "-journal"]) {
          if (await IOUtils.exists(sourcePath + suffix)) {
            await IOUtils.copy(sourcePath + suffix, destPath + suffix);
          }
        }
      }
    }
    await IOUtils.copy(sourcePath, destPath);
  },

  /**
   * Copy a database that may be in use, including any changes that are still
   * in its write-ahead log.
   *
   * @param {string} sourcePath
   * @param {string} destPath
   */
  async _copyDatabase(sourcePath, destPath) {
    let connection = await lazy.Sqlite.openConnection({
      path: sourcePath,
      readOnly: true,
    });
    try {
      await connection.backup(destPath, DATABASE_PAGES_PER_STEP);
    } finally {
      await connection.close();
    }
  },
};
