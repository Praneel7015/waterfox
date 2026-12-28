/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  ProfileExporter: "resource:///modules/profiles/ProfileExporter.sys.mjs",
  ProfilesDatastoreService:
    "moz-src:///toolkit/profile/ProfilesDatastoreService.sys.mjs",
  SelectableProfileService:
    "resource:///modules/profiles/SelectableProfileService.sys.mjs",
  Sqlite: "resource://gre/modules/Sqlite.sys.mjs",
});

ChromeUtils.defineLazyGetter(lazy, "logConsole", () =>
  console.createInstance({ prefix: "ProfileImporter", maxLogLevel: "Warn" })
);

const PROFILES_DIR = "Profiles";
const PROFILE_GROUPS_DIR = "Profile Groups";
const AVATARS_DIR = "avatars";
const PROFILES_INI = "profiles.ini";
const PREFS_FILE = "prefs.js";

/**
 * Resolve a relative path that may have been written by another platform.
 *
 * @param {string} rootPath
 * @param {string} path
 * @returns {string|null} The full path, or null if it is outside of rootPath.
 */
function resolveStoredPath(rootPath, path) {
  let parts = path.split(path.includes("/") ? "/" : "\\");
  return parts.some(part => !part || part == "..")
    ? null
    : PathUtils.join(rootPath, ...parts);
}

/**
 * Adds existing profiles to the current profile group.
 */
export const ProfileImporter = {
  /**
   * @typedef {object} ImportResult
   * @property {number} imported How many profiles were added.
   * @property {number} existing How many profiles were already in the group.
   * @property {string[]} skipped Profile directories that were not added,
   *   because they are in use, belong to another installation or group, or
   *   could not be copied.
   */

  /**
   * Import every profile found in a directory, which can be a profile, a folder
   * created by ProfileExporter or a user data directory. Profiles that are
   * already inside of this user data directory are added in place, and any
   * others are copied.
   *
   * @param {string} sourcePath
   * @returns {Promise<ImportResult>}
   */
  async importFrom(sourcePath) {
    let { constructor: datastore } = lazy.ProfilesDatastoreService;
    let dataRoot = datastore.getDirectory("UAppData");

    let existingPaths = new Set([datastore.getDirectory("ProfD").path]);
    for (let profile of await lazy.SelectableProfileService.getAllProfiles()) {
      existingPaths.add(profile.path);
    }

    let otherGroupsPaths = await this._getOtherGroupsPaths(dataRoot.path);

    let existing = 0;
    let skipped = [];
    let sources = [];
    let toolkitProfiles = [];
    for (let source of await this._findProfiles(sourcePath)) {
      if (existingPaths.has(source.path)) {
        existing++;
        continue;
      }
      if (otherGroupsPaths.has(source.path)) {
        skipped.push(source.path);
        continue;
      }

      source.dir = await IOUtils.getDirectory(source.path);
      source.inPlace = dataRoot.contains(source.dir);
      if (source.inPlace) {
        let toolkitProfile = this._getToolkitProfile(source.dir);
        if (toolkitProfile) {
          if (!(await this._canMove(toolkitProfile))) {
            skipped.push(source.path);
            continue;
          }
          toolkitProfiles.push(toolkitProfile);
        }
      }
      sources.push(source);
    }

    await this._removeFromProfilesIni(toolkitProfiles);

    let imported = 0;
    for (let source of sources) {
      try {
        let profile = source.inPlace
          ? await lazy.SelectableProfileService.addExistingProfile(source.dir)
          : await this._addCopy(source.dir, source.name);
        imported++;
        await this._applyMetadata(profile, source).catch(e =>
          lazy.logConsole.warn(`Failed to restore details of ${source.path}`, e)
        );
      } catch (e) {
        lazy.logConsole.error(`Failed to import ${source.path}`, e);
        skipped.push(source.path);
      }
    }

    return { imported, existing, skipped };
  },

  /**
   * @param {string} dataRootPath
   * @returns {Promise<Set<string>>} The profiles of every other group that is
   *   still used by an installation.
   */
  async _getOtherGroupsPaths(dataRootPath) {
    let { profiles } = lazy.ProfilesDatastoreService.toolkitProfileService;
    let storeIDs = new Set([...profiles].map(({ storeID }) => storeID));
    storeIDs.delete(lazy.SelectableProfileService.storeID);
    return new Set(
      (await this._readProfileGroups(dataRootPath))
        .filter(({ storeID }) => storeIDs.has(storeID))
        .map(({ path }) => path)
    );
  },

  _getToolkitProfile(dir) {
    let { profiles } = lazy.ProfilesDatastoreService.toolkitProfileService;
    return [...profiles].find(({ rootDir }) => rootDir.equals(dir));
  },

  /**
   * @param {nsIToolkitProfile} toolkitProfile
   * @returns {Promise<boolean>} False if the profile is in use, or if another
   *   group or installation depends on its entry in profiles.ini.
   */
  async _canMove(toolkitProfile) {
    if (
      toolkitProfile.storeID ||
      (await this._isInstallDefault(toolkitProfile))
    ) {
      return false;
    }
    try {
      toolkitProfile.lock({}).unlock();
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Profiles in a group must not have their own entry in profiles.ini.
   * Otherwise the entry is assigned the group's ID when the profile is next
   * used, and the group can no longer be matched to a single entry.
   *
   * This must happen before the group is changed, because that can update
   * profiles.ini in a way that prevents saving the list again until a restart.
   *
   * @param {nsIToolkitProfile[]} toolkitProfiles
   */
  async _removeFromProfilesIni(toolkitProfiles) {
    if (!toolkitProfiles.length) {
      return;
    }
    let { toolkitProfileService } = lazy.ProfilesDatastoreService;
    if (toolkitProfileService.isListOutdated) {
      throw new Error("profiles.ini has changed since it was loaded");
    }
    for (let toolkitProfile of toolkitProfiles) {
      toolkitProfile.remove(false);
    }
    await toolkitProfileService.asyncFlush();
  },

  /**
   * @param {nsIFile} dir
   * @param {string} name
   * @returns {Promise<SelectableProfile>}
   */
  async _addCopy(dir, name) {
    let destDir = await lazy.SelectableProfileService.createProfileDirs(name);
    try {
      await lazy.ProfileExporter.copyDirectory(dir.path, destDir.path);
      return await lazy.SelectableProfileService.addExistingProfile(destDir);
    } catch (e) {
      await IOUtils.remove(destDir.path, {
        recursive: true,
        retryReadonly: true,
      });
      throw e;
    }
  },

  async _applyMetadata(profile, { name, theme, avatar, avatarPath }) {
    let names = new Set(
      (await lazy.SelectableProfileService.getAllProfiles())
        .filter(({ id }) => id != profile.id)
        .map(other => other.name)
    );
    let uniqueName = name;
    for (let i = 2; names.has(uniqueName); i++) {
      uniqueName = `${name} (${i})`;
    }
    await profile.setNameAsync(uniqueName);

    if (theme) {
      await profile.setThemeAsync(theme);
    }
    if (avatarPath && (await IOUtils.exists(avatarPath))) {
      await profile.setAvatar(await File.createFromFileName(avatarPath));
    } else if (avatar && !avatarPath) {
      await profile.setAvatar(avatar);
    }
  },

  /**
   * @param {string} sourcePath
   * @returns {Promise<object[]>} The path of each profile, with its name and
   *   any theme and avatar that were stored for it.
   */
  async _findProfiles(sourcePath) {
    if (await this._isProfile(sourcePath)) {
      return [{ path: sourcePath, name: this._nameFromPath(sourcePath) }];
    }

    let found = new Map();
    let add = async (path, name) => {
      if (path && !found.has(path) && (await this._isProfile(path))) {
        found.set(path, { path, name });
      }
    };

    for (let { path, name } of await this._readProfilesIni(sourcePath)) {
      await add(path, name);
    }
    for (let parent of [PathUtils.join(sourcePath, PROFILES_DIR), sourcePath]) {
      if (await IOUtils.exists(parent)) {
        for (let path of await IOUtils.getChildren(parent)) {
          await add(path, this._nameFromPath(path));
        }
      }
    }

    for (let metadata of await this._readProfileGroups(sourcePath)) {
      let profile = found.get(metadata.path);
      if (profile) {
        Object.assign(profile, metadata);
      }
    }
    return [...found.values()];
  },

  async _isProfile(path) {
    return IOUtils.exists(PathUtils.join(path, PREFS_FILE));
  },

  _nameFromPath(path) {
    return PathUtils.filename(path).replace(/^\w{8}\./, "");
  },

  async _parseIni(path) {
    if (!(await IOUtils.exists(path))) {
      return null;
    }
    return Cc["@mozilla.org/xpcom/ini-parser-factory;1"]
      .getService(Ci.nsIINIParserFactory)
      .createINIParser(await IOUtils.getFile(path));
  },

  async _readProfilesIni(rootPath) {
    let ini = await this._parseIni(PathUtils.join(rootPath, PROFILES_INI));
    let profiles = [];
    for (let section of ini?.getSections() ?? []) {
      if (!/^Profile\d+$/.test(section)) {
        continue;
      }
      let path = ini.getString(section, "Path");
      if (ini.getString(section, "IsRelative") == "1") {
        path = resolveStoredPath(rootPath, path);
      } else if (!PathUtils.isAbsolute(path)) {
        continue;
      }
      profiles.push({ path, name: ini.getString(section, "Name") });
    }
    return profiles;
  },

  async _readProfileGroups(rootPath) {
    let groupsPath = PathUtils.join(rootPath, PROFILE_GROUPS_DIR);
    let files = await IOUtils.getChildren(groupsPath, { ignoreAbsent: true });
    let profiles = [];
    for (let path of files.filter(file => file.endsWith(".sqlite"))) {
      try {
        for (let row of await this._readProfileRows(path)) {
          let value = column => row.getResultByName(column);
          let avatar = value("avatar");
          let avatarPath = PathUtils.join(groupsPath, AVATARS_DIR, avatar);
          profiles.push({
            storeID: PathUtils.filename(path).replace(/\.sqlite$/, ""),
            path: resolveStoredPath(rootPath, value("path")),
            name: value("name"),
            theme: {
              themeId: value("themeId"),
              themeFg: value("themeFg"),
              themeBg: value("themeBg"),
            },
            avatar,
            // Custom avatars are named with a UUID.
            avatarPath: /^[\da-f-]{36}$/.test(avatar) ? avatarPath : null,
          });
        }
      } catch (e) {
        lazy.logConsole.warn(`Could not read the profile group ${path}`, e);
      }
    }
    return profiles;
  },

  async _readProfileRows(path, ignoreLockingMode = false) {
    let connection;
    try {
      connection = await lazy.Sqlite.openConnection({
        path,
        readOnly: true,
        ignoreLockingMode,
      });
      return await connection.execute("SELECT * FROM Profiles;");
    } catch (e) {
      if (ignoreLockingMode) {
        throw e;
      }
    } finally {
      await connection?.close();
    }
    // Databases that use a write-ahead log can't be locked in a read-only
    // directory.
    return this._readProfileRows(path, true);
  },

  /**
   * @param {nsIToolkitProfile} toolkitProfile
   * @returns {Promise<boolean>} Whether any installation starts this profile.
   */
  async _isInstallDefault(toolkitProfile) {
    let dataRoot =
      lazy.ProfilesDatastoreService.constructor.getDirectory("UAppData");
    let ini = await this._parseIni(PathUtils.join(dataRoot.path, PROFILES_INI));
    let relativePath = toolkitProfile.rootDir.getRelativePath(dataRoot);
    for (let section of ini?.getSections() ?? []) {
      if (section.startsWith("Install")) {
        let path = ini.getString(section, "Default");
        if (path == relativePath || path == toolkitProfile.rootDir.path) {
          return true;
        }
      }
    }
    return false;
  },
};
