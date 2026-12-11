import fs from 'fs';
import { execSync } from 'child_process';
import spawn from 'cross-spawn';
import semver from 'semver';
import path from 'path';
import { fileURLToPath } from 'url';
import * as asar from '@electron/asar';
import IsDesktopInjector from '../skeleton/modules/autoupdate/isDesktopInjector.js';
import Log from './log.js';
import { sanitizeInstallEnv } from './electronBuilder.js';
import MeteorManager from './meteorManager.js';

const { join } = path;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sll = (text) => process.stdout.write(text ? `${text}\r` : '\r');

// Matches any rspack-emitted chunk/asset URL across @meteorjs/rspack@1.x defaults
// (build-chunks/, build-assets/) and @meteorjs/rspack@2.x METEOR_LOCAL_DIR-derived
// suffixes (build-chunks-local/, build-chunks-local-desktop/, build-assets-…).
// Basename class [^/]+ covers every path.basename(METEOR_LOCAL_DIR) the upstream
// algorithm at @meteorjs/rspack/rspack.config.js:247-261 can produce.
const RSPACK_CHUNK_URL_RE = /\/(build-(?:chunks|assets)(?:-[^/]+)?|__rspack__)\/[^"']+/g;
const RSPACK_CHUNK_PATH_RE = /^build-(?:chunks|assets)(?:-[^/]+)?\//;

/**
 * Recursively collects JavaScript file paths from a directory.
 *
 * @param {String} dirPath - Directory to scan.
 *
 * @returns {Array<String>} - Absolute JavaScript file paths.
 */
const collectJavaScriptFilesRecursive = function (dirPath) {
    if (!fs.existsSync(dirPath)) {
        return [];
    }

    return fs.readdirSync(dirPath, { recursive: true, withFileTypes: true })
        .filter((dirent) => dirent.isFile() && dirent.name.endsWith('.js'))
        .map((dirent) => path.join(dirent.parentPath, dirent.name));
};

/**
 * Applies Electron compatibility patches to a Meteor client JavaScript bundle.
 *
 * @param {String} source - Original JavaScript source.
 * @param {Boolean} replaceBarePackageAssign - Whether to rewrite bare Package assignments.
 * @param {Boolean} replaceAppSafeInit - Whether to rewrite app-level safe-init globals.
 *
 * @returns {String} - Patched JavaScript source.
 */
const patchClientBundleJs = function (source, replaceBarePackageAssign = false, replaceAppSafeInit = false) {
    const appSafeInitRe = /if\s*\(\s*typeof\s+([a-zA-Z0-9_$]+)\s*===\s*['"]undefined['"]\s*\)\s*\{\s*\1\s*=/g;
    let patched = source
        .replace(/var global = this;/g, 'var global = window;')
        .replace(/global\s*=\s*this;/g, 'global = window;')
        .replace(/\}\)\.call\(this\)/g, '}).call(this || window)')
        .replace(/\}\.call\(this\)/g, '}.call(this || window)')
        .replace(/\bimport\.meta\b/g, '({url: location.href})');

    if (replaceBarePackageAssign) {
        patched = patched.replace(/^([a-zA-Z0-9_$]+)\s*=\s*(Package[.[].*)/gm, 'window.$1 = $2');
    }

    if (replaceAppSafeInit) {
        patched = patched
            .replace(appSafeInitRe, "if (typeof window.$1 === 'undefined') { window.$1 =")
            .replace(/var require = meteorInstall/g, 'var require = window.meteorInstall');
    }

    return patched;
};

/**
 * Checks whether JavaScript source still contains unpatched ESM-incompatible patterns.
 *
 * @param {String} source - JavaScript source.
 * @param {Boolean} checkBarePackageAssign - Whether to flag bare Package assignments.
 *
 * @returns {Boolean} - Returns true when residual patterns remain.
 */
const hasResidualClientEsmPatterns = function (source, checkBarePackageAssign = false) {
    const barePackageAssignRegex = /^([a-zA-Z0-9_$]+)\s*=\s*(Package[.[].*)/m;

    return source.includes('var global = this;')
        || !!source.match(/\}\)\.call\(this\)(?!\s*\|\|)/)
        || source.includes('import.meta')
        || (checkBarePackageAssign && !!source.match(barePackageAssignRegex));
};

/**
 * Reconciles manifest-managed script tags in index.html with authoritative program.json URLs.
 *
 * This prevents stale bootstrap HTML from omitting newly required package scripts or pointing
 * at older hashed assets when `index.html` is fetched from a running dev server but
 * `program.json` comes from the current on-disk `web.browser` build.
 *
 * The reconciliation is deliberately generic:
 * - it only manages relative/local script tags, not absolute remote URLs
 * - it preserves inline scripts such as `__meteor_runtime_config__`
 * - it uses manifest order for both Babel-style and Rspack-style JS entries
 *
 * @param {String} indexHtmlPath - Path to the copied index.html file.
 * @param {Object} programJson - Parsed `program.json` manifest object.
 * @param {Object} log - Logger instance.
 *
 * @returns {Object} - Reconciliation result.
 */
const reconcileIndexHtmlScriptsWithManifest = function (indexHtmlPath, programJson, log) {
    const htmlContent = fs.readFileSync(indexHtmlPath, 'utf8');
    const manifestUrls = ((programJson && programJson.manifest) || [])
        .filter((entry) => entry.type === 'js' && typeof entry.url === 'string' && entry.url.length > 0)
        .map((entry) => entry.url);

    if (manifestUrls.length === 0) {
        return {
            changed: false,
            localScriptCount: 0,
            manifestScriptCount: 0,
            reason: 'manifest has no js urls'
        };
    }

    const scriptTagRegex = /<script\b[^>]*\bsrc="([^"]+)"[^>]*><\/script>/g;
    const matches = [...htmlContent.matchAll(scriptTagRegex)];
    const localScriptMatches = matches.filter((match) => {
        const src = match[1];
        return !/^[a-z]+:\/\//i.test(src) && !src.startsWith('//');
    });

    if (localScriptMatches.length === 0) {
        return {
            changed: false,
            localScriptCount: 0,
            manifestScriptCount: manifestUrls.length,
            reason: 'index has no local script tags'
        };
    }

    const currentUrls = localScriptMatches.map((match) => match[1]);
    const isAlreadyAligned = currentUrls.length === manifestUrls.length
        && currentUrls.every((url, index) => url === manifestUrls[index]);

    if (isAlreadyAligned) {
        return {
            changed: false,
            localScriptCount: currentUrls.length,
            manifestScriptCount: manifestUrls.length,
            reason: 'already aligned'
        };
    }

    const firstMatch = localScriptMatches[0];
    const lastMatch = localScriptMatches[localScriptMatches.length - 1];
    const firstIndex = firstMatch.index;
    const lastIndex = lastMatch.index + lastMatch[0].length;
    const manifestScriptBlock = manifestUrls
        .map((url) => `<script src="${url}"></script>`)
        .join('\n');
    const updatedHtml = `${htmlContent.slice(0, firstIndex)}${manifestScriptBlock}${htmlContent.slice(lastIndex)}`;

    fs.writeFileSync(indexHtmlPath, updatedHtml);
    log.info(
        'reconciled index.html script tags with authoritative manifest '
        + `(${currentUrls.length} local tag(s) → ${manifestUrls.length} manifest tag(s))`
    );

    return {
        changed: true,
        localScriptCount: currentUrls.length,
        manifestScriptCount: manifestUrls.length,
        reason: 'rewrote local script block'
    };
};

/**
 * Recursively sets permissions on a directory and all its contents.
 * @param {string} dirPath - directory path
 * @param {Number} mode - octal permission mode (e.g. 0o777)
 */
function chmodRecursive(dirPath, mode) {
    fs.chmodSync(dirPath, mode);
    fs.readdirSync(dirPath, { withFileTypes: true }).forEach((dirent) => {
        const full = path.join(dirPath, dirent.name);
        if (dirent.isDirectory()) {
            chmodRecursive(full, mode);
        } else {
            fs.chmodSync(full, mode);
        }
    });
}

// TODO: refactor all strategy ifs to one place

/**
 * Represents the Meteor app.
 * @property {MeteorDesktop} $
 * @class
 */
export default class MeteorApp {
    /**
     * @param {MeteorDesktop} $ - context
     * @constructor
     */
    constructor($) {
        this.log = new Log('meteorApp');
        this.$ = $;
        this.meteorManager = new MeteorManager($);
        this.mobilePlatform = null;
        this.oldManifest = null;
        this.injector = new IsDesktopInjector();
        // eslint-disable-next-line prefer-regex-literals
        this.matcher = new RegExp(
            '__meteor_runtime_config__ = JSON.parse\\(decodeURIComponent\\("([^"]*)"\\)\\)'
        );
        // eslint-disable-next-line prefer-regex-literals
        this.replacer = new RegExp(
            '(__meteor_runtime_config__ = JSON.parse\\(decodeURIComponent\\()"([^"]*)"(\\)\\))'
        );
        this.meteorVersion = null;
        this.indexHTMLstrategy = null;

        this.indexHTMLStrategies = {
            INDEX_FROM_LOCAL_BUILD: 1,
            INDEX_FROM_RUNNING_SERVER: 2
        };

        this.deprectatedPackages = ['omega:meteor-desktop-localstorage'];
    }

    /**
     * Remove any deprecated packages from meteor project.
     * @returns {Promise<void>}
     */
    async removeDeprecatedPackages() {
        try {
            if (this.meteorManager.checkPackages(this.deprectatedPackages)) {
                this.log.info('deprecated meteor plugins found, removing them');
                await this.meteorManager.deletePackages(this.deprectatedPackages);
            }
        } catch (e) {
            throw new Error(e);
        }
    }

    /**
     * Adds entry to .meteor/.gitignore if necessary.
     */
    updateGitIgnore() {
        this.log.verbose('updating .meteor/.gitignore');
        // Lets read the .meteor/.gitignore and filter out blank lines.
        const gitIgnore = fs.readFileSync(this.$.env.paths.meteorApp.gitIgnore, 'utf8')
            .split('\n').filter((ignoredPath) => ignoredPath.trim() !== '');

        if (!~gitIgnore.indexOf(this.$.env.paths.electronApp.rootName)) {
            this.log.verbose(`adding ${this.$.env.paths.electronApp.rootName} to .meteor/.gitignore`);
            gitIgnore.push(this.$.env.paths.electronApp.rootName);

            fs.writeFileSync(this.$.env.paths.meteorApp.gitIgnore, gitIgnore.join('\n'), 'utf8');
        }
    }

    /**
     * Reads the Meteor release version used in the app.
     * @returns {string}
     */
    getMeteorRelease() {
        let release = fs.readFileSync(this.$.env.paths.meteorApp.release, 'utf8')
            .replace(/\r/gm, '')
            .split('\n')[0];
        ([, release] = release.split('@'));
        // We do not care if it is beta.
        if (~release.indexOf('-')) {
            ([release] = release.split('-'));
        }
        return release;
    }

    /**
     * Cast Meteor release to semver version.
     * @returns {string}
     */
    castMeteorReleaseToSemver() {
        return `${this.getMeteorRelease()}.0.0`.match(/(^\d+\.\d+\.\d+)/gmi)[0];
    }

    /**
     * Validate meteor version against a versionRange.
     * @param {string} versionRange - semver version range
     */
    checkMeteorVersion(versionRange) {
        const release = this.castMeteorReleaseToSemver();
        if (!semver.satisfies(release, versionRange)) {
            if (this.$.env.options.skipMobileBuild) {
                throw new Error(`wrong meteor version (${release}) in project - only `
                    + `${versionRange} is supported`);
            } else {
                throw new Error(`wrong meteor version (${release}) in project - only `
                    + `${versionRange} is supported for automatic meteor builds (you can always `
                    + 'try with `--skip-mobile-build` if you are using meteor >= 1.2.1`');
            }
        }
    }

    /**
     * Decides which strategy to use while trying to get client build out of Meteor project.
     * @returns {number}
     */
    chooseStrategy() {
        if (this.$.env.options.forceLegacyBuild) {
            return this.indexHTMLStrategies.INDEX_FROM_LOCAL_BUILD;
        }

        const release = this.castMeteorReleaseToSemver();
        if (semver.satisfies(release, '> 1.3.4')) {
            return this.indexHTMLStrategies.INDEX_FROM_RUNNING_SERVER;
        }
        if (semver.satisfies(release, '1.3.4')) {
            const explodedVersion = this.getMeteorRelease().split('.');
            if (explodedVersion.length >= 4) {
                if (Number(explodedVersion[3]) > 1) {
                    return this.indexHTMLStrategies.INDEX_FROM_RUNNING_SERVER;
                }
                return this.indexHTMLStrategies.INDEX_FROM_LOCAL_BUILD;
            }
        }
        return this.indexHTMLStrategies.INDEX_FROM_LOCAL_BUILD;
    }

    /**
     * Checks required preconditions.
     * - Meteor version
     * - is mobile platform added
     */
    async checkPreconditions() {
        if (this.$.env.options.skipMobileBuild) {
            this.checkMeteorVersion('>= 1.2.1');
        } else {
            this.checkMeteorVersion('>= 1.3.3');
            this.indexHTMLstrategy = this.chooseStrategy();
            if (this.indexHTMLstrategy === this.indexHTMLStrategies.INDEX_FROM_LOCAL_BUILD) {
                this.log.debug(
                    'meteor version is < 1.3.4.2 so the index.html from local build will'
                    + ' be used'
                );
            } else {
                this.log.debug(
                    'meteor version is >= 1.3.4.2 so the index.html will be downloaded '
                    + 'from the running server'
                );
            }
        }

        if (!this.$.env.options.skipMobileBuild
            && this.indexHTMLstrategy === this.indexHTMLStrategies.INDEX_FROM_LOCAL_BUILD) {
            const platforms = fs.readFileSync(this.$.env.paths.meteorApp.platforms, 'utf8');
            if (!~platforms.indexOf('android') && !~platforms.indexOf('ios')) {
                if (!this.$.env.options.android) {
                    this.mobilePlatform = 'ios';
                } else {
                    this.mobilePlatform = 'android';
                }
                this.log.warn(`no mobile target detected - will add '${this.mobilePlatform}' `
                    + 'just to get a mobile build');
                try {
                    await this.addMobilePlatform(this.mobilePlatform);
                } catch (e) {
                    this.log.error('failed to add a mobile platform - please try to do it manually');
                    throw e;
                }
            }
        }
    }

    /**
     * Tries to add a mobile platform to meteor project.
     * @param {string} platform - platform to add
     * @returns {Promise}
     */
    addMobilePlatform(platform) {
        return new Promise((resolve, reject) => {
            const currentPlatforms = fs.readFileSync(this.$.env.paths.meteorApp.platforms, 'utf8');
            if (~currentPlatforms.indexOf('android') || ~currentPlatforms.indexOf('ios')) {
                this.log.verbose('mobile platform already present, skipping add');
                resolve();
                return;
            }
            this.log.verbose(`adding mobile platform: ${platform}`);
            spawn('meteor', ['add-platform', platform], {
                cwd: this.$.env.paths.meteorApp.root,
                stdio: this.$.env.stdio
            }).on('exit', () => {
                const updatedPlatforms = fs.readFileSync(this.$.env.paths.meteorApp.platforms, 'utf8');
                if (!~updatedPlatforms.indexOf('android') && !~updatedPlatforms.indexOf('ios')) {
                    reject();
                } else {
                    resolve();
                }
            });
        });
    }

    /**
     * Tries to remove a mobile platform from meteor project.
     * @param {string} platform - platform to remove
     * @returns {Promise}
     */
    removeMobilePlatform(platform) {
        if (this.$.env.options.skipRemoveMobilePlatform) {
            return Promise.resolve();
        }
        return new Promise((resolve, reject) => {
            const currentPlatforms = fs.readFileSync(this.$.env.paths.meteorApp.platforms, 'utf8');
            if (!~currentPlatforms.indexOf(platform)) {
                this.log.verbose(`mobile platform '${platform}' already absent, skipping remove`);
                resolve();
                return;
            }
            this.log.verbose(`removing mobile platform: ${platform}`);
            spawn('meteor', ['remove-platform', platform], {
                cwd: this.$.env.paths.meteorApp.root,
                stdio: this.$.env.stdio,
                env: { METEOR_PRETTY_OUTPUT: 0, ...process.env }
            }).on('exit', () => {
                const updatedPlatforms = fs.readFileSync(this.$.env.paths.meteorApp.platforms, 'utf8');
                if (~updatedPlatforms.indexOf(platform)) {
                    reject();
                } else {
                    resolve();
                }
            });
        });
    }

    /**
     * Just checks for index.html and program.json existence.
     * Uses mtime as a fast pre-check before reading file content (FIX 10).
     * Handles partial JSON reads from concurrent Meteor writes gracefully (FIX 4).
     * @returns {boolean}
     */
    isBuildReady() {
        const legacyMode = this.indexHTMLstrategy === this.indexHTMLStrategies.INDEX_FROM_LOCAL_BUILD;
        const programPath = legacyMode
            ? this.$.env.paths.meteorApp.legacyBuildProgramJson
            : this.$.env.paths.meteorApp.webBrowserProgramJson;

        if (legacyMode && !this.$.utils.exists(this.$.env.paths.meteorApp.legacyBuildIndex)) {
            return false;
        }
        if (!this.$.utils.exists(programPath)) {
            return false;
        }
        if (!this.oldManifest) {
            return true;
        }

        // Fast mtime check: skip content read if file hasn't changed on disk
        try {
            const mtime = fs.statSync(programPath).mtimeMs;
            if (mtime === this.programJsonMtime) {
                return false;
            }
            this.programJsonMtime = mtime;
        } catch {
            return false;
        }

        // Content read — wrapped to handle partial writes from Meteor (FIX 4)
        try {
            return this.oldManifest !== fs.readFileSync(programPath, 'utf8');
        } catch {
            return false;
        }
    }

    /**
     * Fetches index.html from running project.
     * @returns {Promise.<String>}
     */
    async acquireIndex() {
        const port = (this.$.env.options.port) ? this.$.env.options.port : 3080;
        const url = `http://127.0.0.1:${port}/`;
        this.log.info('acquiring index.html');
        this.log.debug(`fetching index.html from ${url}`);
        const res = await fetch(url);
        this.log.debug(`index.html fetch status: ${res.status}`);
        const text = await res.text();
        if (!res.ok) {
            this.log.debug(`index.html response body: ${text.substring(0, 500)}`);
            throw new Error(`failed to fetch index.html: HTTP ${res.status} from ${url}`);
        }
        if (!text.trim()) {
            throw new Error(`fetched index.html from ${url} but got empty response`);
        }
        if (/<title>\s*Meteor App\s*[-—]\s*Error\s*<\/title>/i.test(text)) {
            const logMatch = text.match(/<code[^>]*class="[^"]*log-content[^"]*"[^>]*>([\s\S]*?)<\/code>/i);
            const meteorErr = logMatch
                ? logMatch[1]
                    .replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
                    .trim()
                : '(could not parse Meteor error log from response)';
            throw new Error(
                `meteor server at ${url} returned its "Meteor App - Error" page — refusing to pack the error HTML.\n`
                + `meteor reported:\n${meteorErr}\n`
                + 'fix the meteor build error first, then retry.'
            );
        }
        return text;
    }

    /**
     * Reads program.json from the on-disk web.browser build output.
     * The file is always present on disk by the time isBuildReady() returns true.
     * @returns {Object}
     */
    acquireManifest() {
        const programJsonPath = this.$.env.paths.meteorApp.webBrowserProgramJson;
        this.log.info('acquiring program.json from local build');
        this.log.debug(`reading program.json from ${programJsonPath}`);
        if (!fs.existsSync(programJsonPath)) {
            throw new Error(
                `program.json not found at ${programJsonPath}. `
                + 'Ensure the Meteor app has completed its initial build.'
            );
        }
        const text = fs.readFileSync(programJsonPath, 'utf8');
        const trimmed = text.trim();
        if (!trimmed) {
            throw new Error(`program.json at ${programJsonPath} is empty`);
        }
        try {
            return JSON.parse(text);
        } catch (e) {
            this.log.debug(`program.json raw content: ${text.substring(0, 500)}`);
            throw new Error(`program.json at ${programJsonPath} is not valid JSON: ${e.message}`);
        }
    }

    /**
     * Tries to get a mobile build from meteor app.
     * In case of failure leaves a meteor.log.
     * A lot of stuff is happening here - but the main aim is to get a build from
     * Meteor build output and exit as soon as possible.
     *
     * @returns {Promise}
     */
    buildMobileTarget() {
        const programJson = (this.indexHTMLstrategy === this.indexHTMLStrategies.INDEX_FROM_LOCAL_BUILD)
            ? this.$.env.paths.meteorApp.legacyBuildProgramJson
            : this.$.env.paths.meteorApp.webBrowserProgramJson;

        if (this.$.utils.exists(programJson)) {
            this.oldManifest = fs.readFileSync(programJson, 'utf8');
            try { this.programJsonMtime = fs.statSync(programJson).mtimeMs; } catch { this.programJsonMtime = 0; }
        }

        return new Promise((resolve, reject) => {
            const self = this;
            let log = '';
            let desiredExit = false;
            let buildTimeout = null;
            let errorTimeout = null;
            let messageTimeout = null;
            let killTimeout = null;
            let buildCheckInterval = null;
            let portProblem = false;

            function windowsKill(pid) {
                self.log.debug(`killing pid: ${pid}`);
                spawn.sync('taskkill', ['/pid', pid, '/f', '/t']);

                // We will look for other process which might have been created outside the
                // process tree.
                // Lets list all node.exe processes.

                const out = spawn
                    .sync(
                        'wmic',
                        ['process', 'where', 'caption="node.exe"', 'get', 'commandline,processid']
                    )
                    .stdout.toString('utf-8')
                    .split('\n');
                const args = self.prepareArguments();
                // Lets mount regex.
                const regexV1 = new RegExp(`${args.join('\\s+')}\\s+(\\d+)`, 'gm');
                const regexV2 = new RegExp(`"${args.join('"\\s+"')}"\\s+(\\d+)`, 'gm');
                // No we will check for those with the matching params.
                out.forEach((line) => {
                    const match = regexV1.exec(line) || regexV2.exec(line) || false;
                    if (match) {
                        self.log.debug(`killing pid: ${match[1]}`);
                        spawn.sync('taskkill', ['/pid', match[1], '/f', '/t']);
                    }
                    regexV1.lastIndex = 0;
                    regexV2.lastIndex = 0;
                });
            }

            function writeLog() {
                fs.writeFileSync('meteor.log', log, 'utf8');
            }

            function clearTimeoutsAndIntervals() {
                clearInterval(buildCheckInterval);
                clearTimeout(buildTimeout);
                clearTimeout(errorTimeout);
                clearTimeout(messageTimeout);
                clearTimeout(killTimeout);
            }

            const args = this.prepareArguments();

            this.log.info(`running "meteor ${args.join(' ')}"... this might take a while`);

            const env = { METEOR_PRETTY_OUTPUT: 0, METEOR_NO_RELEASE_CHECK: 1 };
            if (this.$.env.isProductionBuild()) {
                env.NODE_ENV = 'production';
            }
            if (this.$.env.options.prodDebug) {
                env.METEOR_DESKOP_PROD_DEBUG = true;
            }

            // Lets spawn meteor. Inherit process.env first, then layer the
            // explicit overrides on top — the reverse order (Object.assign(env,
            // process.env)) silently undoes NODE_ENV=production whenever the
            // parent shell has its own NODE_ENV, see seed meteor-desktop-7691.
            const child = spawn(
                'meteor',
                args,
                {
                    env: { ...process.env, ...env },
                    cwd: this.$.env.paths.meteorApp.root
                },
                { shell: true }
            );

            // Kills the currently running meteor command.
            function kill(signal = 'SIGKILL') {
                sll('');
                child.kill(signal);
                if (self.$.env.os.isWindows) {
                    windowsKill(child.pid);
                }
            }

            function exit() {
                killTimeout = setTimeout(() => {
                    clearTimeoutsAndIntervals();
                    desiredExit = true;
                    kill('SIGTERM');
                    resolve();
                }, 500);
            }

            function copyBuild() {
                self.copyBuild().then(() => {
                    exit();
                }).catch(() => {
                    clearTimeoutsAndIntervals();
                    kill();
                    writeLog();
                    reject('copy');
                });
            }

            buildCheckInterval = setInterval(() => {
                // Check if we already have a build ready.
                if (this.isBuildReady()) {
                    // Clear immediately to prevent double-trigger if copyBuild takes >1s
                    clearInterval(buildCheckInterval);
                    if (this.indexHTMLstrategy
                        === this.indexHTMLStrategies.INDEX_FROM_LOCAL_BUILD) {
                        copyBuild();
                    }
                }
            }, 1000);

            child.stderr.on('data', (chunk) => {
                const line = chunk.toString('utf8');
                log += `${line}\n`;
                if (errorTimeout) {
                    clearTimeout(errorTimeout);
                }
                // Do not exit if this is the warning for using --production.
                // Output exceeds -> https://github.com/meteor/meteor/issues/8592
                if (
                    !~line.indexOf('--production')
                    && !~line.indexOf('Output exceeds ')
                    && !~line.indexOf('Node#moveTo')
                    && !~line.indexOf('Browserslist')
                    && !~line.indexOf('Failed to start watcher')
                    && !~line.indexOf('CDN_URL')
                    && (
                        Array.isArray(self.$.env.options.ignoreStderr)
                        && self.$.env.options.ignoreStderr.every((str) => !~line.indexOf(str))
                    )
                ) {
                    self.log.warn('STDERR:', line);
                    // We will exit 1s after last error in stderr.
                    errorTimeout = setTimeout(() => {
                        clearTimeoutsAndIntervals();
                        kill();
                        writeLog();
                        reject('error');
                    }, 1000);
                }
            });

            child.stdout.on('data', (chunk) => {
                const line = chunk.toString('utf8');
                if (!desiredExit && line.trim().replace(/[\n\r\t\v\f]+/gm, '') !== '') {
                    const linesToDisplay = line.trim()
                        .split('\n\r');
                    // Only display last line from the chunk.
                    const sanitizedLine = linesToDisplay.pop().replace(/[\n\r\t\v\f]+/gm, '');
                    sll(sanitizedLine);
                }
                log += `${line}\n`;
                if (~line.indexOf('after_platform_add')) {
                    sll('');
                    this.log.info('done... 10%');
                }

                if (~line.indexOf('Local package version')) {
                    if (messageTimeout) {
                        clearTimeout(messageTimeout);
                    }
                    messageTimeout = setTimeout(() => {
                        sll('');
                        this.log.info('building in progress...');
                    }, 1500);
                }

                if (~line.indexOf('Preparing mobile project')) {
                    sll('');
                    this.log.info('done... 60%');
                }

                if (~line.indexOf('Can\'t listen on port')) {
                    portProblem = true;
                }

                if (~line.indexOf('Your application has errors')) {
                    if (errorTimeout) {
                        clearTimeout(errorTimeout);
                    }
                    errorTimeout = setTimeout(() => {
                        clearTimeoutsAndIntervals();
                        kill();
                        writeLog();
                        reject('errorInApp');
                    }, 1000);
                }

                if (~line.indexOf('App running at')) {
                    copyBuild();
                }
            });

            // When Meteor exits
            child.on('exit', () => {
                sll('');
                clearTimeoutsAndIntervals();
                if (!desiredExit) {
                    writeLog();
                    if (portProblem) {
                        reject('port');
                    } else {
                        reject('exit');
                    }
                }
            });

            buildTimeout = setTimeout(() => {
                kill();
                writeLog();
                reject('timeout');
            }, this.$.env.options.buildTimeout ? this.$.env.options.buildTimeout * 1000 : 600000);
        });
    }

    /**
     * Replaces the DDP url that was used originally when Meteor was building the client.
     * @param {string} indexHtml - path to index.html from the client
     */
    updateDdpUrl(indexHtml) {
        let content;
        let runtimeConfig;

        try {
            content = fs.readFileSync(indexHtml, 'utf8');
        } catch (e) {
            throw new Error(`error loading index.html file: ${e.message}`);
        }
        if (!this.matcher.test(content)) {
            throw new Error('could not find runtime config in index file');
        }

        try {
            const matches = content.match(this.matcher);
            runtimeConfig = JSON.parse(decodeURIComponent(matches[1]));
        } catch (e) {
            throw new Error(`could not parse runtime config in index file: ${e.message}`);
        }

        if (this.$.env.options.ddpUrl.substr(-1, 1) !== '/') {
            this.$.env.options.ddpUrl += '/';
        }

        runtimeConfig.ROOT_URL = this.$.env.options.ddpUrl;
        runtimeConfig.DDP_DEFAULT_CONNECTION_URL = this.$.env.options.ddpUrl;

        content = content.replace(
            this.replacer, `$1"${encodeURIComponent(JSON.stringify(runtimeConfig))}"$3`
        );

        try {
            fs.writeFileSync(indexHtml, content);
        } catch (e) {
            throw new Error(`error writing index.html file: ${e.message}`);
        }
        this.log.info('successfully updated ddp string in the runtime config of a mobile build'
            + ` to ${this.$.env.options.ddpUrl}`);
    }

    /**
     * Prepares the arguments passed to `meteor` command.
     * @returns {string[]}
     */
    prepareArguments() {
        const args = ['run', '--verbose'];
        if (this.$.env.isProductionBuild()) {
            args.push('--production');
        }
        args.push('-p');
        if (this.$.env.options.port) {
            args.push(this.$.env.options.port);
        } else {
            args.push('3080');
        }
        if (this.$.env.options.meteorSettings) {
            args.push('--settings', this.$.env.options.meteorSettings);
        }
        return args;
    }

    /**
     * Validates the mobile build and copies it into electron app.
     */
    async copyBuild() {
        this.log.debug('clearing build dir');
        try {
            await this.$.utils.rmWithRetries('-rf', this.$.env.paths.electronApp.meteorApp);
        } catch (e) {
            throw new Error(e);
        }

        let prefix = 'legacyBuild';
        let copyPathPostfix = '';

        if (this.indexHTMLstrategy === this.indexHTMLStrategies.INDEX_FROM_RUNNING_SERVER) {
            prefix = 'webBrowser';
            copyPathPostfix = `${path.sep}*`;
            let indexHtml;
            try {
                fs.mkdirSync(this.$.env.paths.electronApp.meteorApp);
                indexHtml = await this.acquireIndex();
                fs.writeFileSync(this.$.env.paths.electronApp.meteorAppIndex, indexHtml);
                this.log.info('successfully downloaded index.html from running meteor app');
            } catch (e) {
                this.log.error('error while trying to download index.html for web.browser, '
                    + 'be sure that you are running a meteor server: ', e);
                throw e;
            }
        }

        const buildDir = this.$.env.paths.meteorApp[prefix];
        const { legacyBuildIndex } = this.$.env.paths.meteorApp;
        const buildProgramJson = this.$.env.paths.meteorApp[`${prefix}ProgramJson`];

        if (!this.$.utils.exists(buildDir)) {
            this.log.error(`no build found at ${buildDir}`);
            this.log.error('are you sure meteor has finished building?');
            throw new Error('required file not present');
        }

        if (!this.$.utils.exists(buildProgramJson)) {
            this.log.error('no program.json found in build found at '
                + `${buildDir}`);
            this.log.error('are you sure meteor has finished building?');
            throw new Error('required file not present');
        }

        if (this.indexHTMLstrategy !== this.indexHTMLStrategies.INDEX_FROM_RUNNING_SERVER) {
            if (!this.$.utils.exists(legacyBuildIndex)) {
                this.log.error('no index.html found in build found at '
                    + `${buildDir}`);
                this.log.error('are you sure meteor has finished building?');
                throw new Error('required file not present');
            }
        }

        this.log.verbose('copying browser build');
        if (copyPathPostfix) {
            // webBrowser: copy contents of buildDir into existing meteorApp dir
            fs.readdirSync(buildDir).forEach((item) => {
                if (item === 'index.html' || item === 'program.json') {
                    return;
                }
                fs.cpSync(
                    path.join(buildDir, item),
                    path.join(this.$.env.paths.electronApp.meteorApp, item),
                    { recursive: true }
                );
            });
        } else {
            // legacyBuild: meteorApp was deleted — create it as a copy of buildDir
            fs.cpSync(buildDir, this.$.env.paths.electronApp.meteorApp, { recursive: true });
        }

        // Clear restrictive permissions set by @electron/rebuild on all platforms.
        // attrib command remains Windows-only; chmodRecursive is needed on macOS/Linux too.
        chmodRecursive(this.$.env.paths.electronApp.meteorApp, 0o777);
        if (this.$.env.os.isWindows) {
            execSync(`attrib -r "${this.$.env.paths.electronApp.meteorApp}${path.sep}*.*" /s`);
        }

        if (this.indexHTMLstrategy === this.indexHTMLStrategies.INDEX_FROM_RUNNING_SERVER) {
            let programJson;
            try {
                programJson = this.acquireManifest();
                fs.writeFileSync(
                    this.$.env.paths.electronApp.meteorAppProgramJson,
                    JSON.stringify(programJson, null, 4)
                );
                this.log.info('successfully read program.json from local web.browser build');
            } catch (e) {
                this.log.error('error while trying to read program.json for web.browser,'
                    + ' be sure that Meteor has completed its initial build: ', e);
                throw e;
            }

            try {
                reconcileIndexHtmlScriptsWithManifest(
                    this.$.env.paths.electronApp.meteorAppIndex,
                    programJson,
                    this.log
                );
            } catch (e) {
                this.log.error('error while reconciling index.html with program.json: ', e);
                throw e;
            }
        }

        this.log.info('build copied to electron app');

        this.validateBundleStructure();
        this.$.electronApp.validationGatesPassed.push('A2 bundle structure');

        this.log.debug('copy desktop-hcp.js to meteor build');
        const desktopHcpSrc = join(__dirname, '..', 'skeleton', 'desktop-hcp.js');
        fs.copyFileSync(desktopHcpSrc, path.join(this.$.env.paths.electronApp.meteorApp, path.basename(desktopHcpSrc)));
    }

    /**
     * A2: Validates the copied web.browser build structure after copyBuild.
     * Verifies meteorApp dir exists, index.html is present, and at least one JS file
     * exists at root level (Meteor 3.x single-bundle) or in packages/.
     * @throws {Error} if required files or directories are missing
     */
    validateBundleStructure() {
        const meteorAppDir = this.$.env.paths.electronApp.meteorApp;
        const indexHtml = this.$.env.paths.electronApp.meteorAppIndex;

        if (!fs.existsSync(meteorAppDir)) {
            throw new Error('A2: bundle structure invalid — meteorApp directory not found');
        }

        if (!fs.existsSync(indexHtml)) {
            throw new Error('A2: bundle structure invalid — index.html not found in copied build');
        }

        // Meteor 3.x places a single root-level hash-named JS bundle; older builds use packages/
        const rootJsFiles = fs.readdirSync(meteorAppDir).filter((f) => f.endsWith('.js'));
        const packagesDir = path.join(meteorAppDir, 'packages');
        const packagesJsFiles = fs.existsSync(packagesDir)
            ? fs.readdirSync(packagesDir).filter((f) => f.endsWith('.js'))
            : [];

        if (rootJsFiles.length === 0 && packagesJsFiles.length === 0) {
            throw new Error('A2: bundle structure invalid — no JS files found at root level or in packages/');
        }

        this.log.info(
            `A2: bundle structure OK — index.html present, ${rootJsFiles.length} root JS file(s),`
            + ` ${packagesJsFiles.length} JS file(s) in packages/`
        );
    }

    /**
     * A2.5: Hash coherence gate — validates that every script src and stylesheet <link> href
     * in index.html resolves to a file on disk. Runs auto-repair (program.json lookup then
     * mtime fallback) when a stale hash is detected. Must run after validateBundleStructure
     * (A2) and before injectEsm.
     *
     * Also handles rspack-based builds:
    * - Allows rspack dev-server script tags (/__rspack__/*) as remote-only assets in
    *   development builds, because they bootstrap the real client JavaScript bundle.
     * - Resolves files in the app/ subdirectory via the program.json URL→path manifest map
     *   (rspack places app files in app/ but serves them at root URL paths).
     * - Rewrites unhashed rspack stylesheet <link> hrefs (e.g. /build-chunks-local-desktop/
     *   main.css) to their content-hashed manifest URL, and prunes stylesheet links that have
     *   no bundled asset at all (foreign non-desktop build-context artifacts).
     *
     * @throws {Error} if any script src is missing and cannot be auto-repaired, or if every
     *   stylesheet <link> is unresolvable
     */
    validateHashCoherence() {
        const meteorAppDir = this.$.env.paths.electronApp.meteorApp;
        const indexHtml = this.$.env.paths.electronApp.meteorAppIndex;
        let htmlContent = fs.readFileSync(indexHtml, 'utf8');
        let htmlWasUpdated = false;

        // Build a URL → disk-path map from program.json for rspack-style builds.
        // Rspack places files in the app/ subdirectory but serves them at root URL paths
        // (e.g. url=/global-imports.js maps to path=app/global-imports.js on disk).
        // This map lets us resolve which disk file corresponds to each script src URL.
        let programJsonPath = path.join(meteorAppDir, 'program.json');
        const urlToDiskPath = new Map();
        const authoritativeUrlByServedPath = new Map();
        // rspack content-hashes the main CSS (emitted as type:"asset", not "css") and places it
        // under app/, but Meteor's head.html references it unhashed at the web root. Index every
        // manifest CSS asset by its unhashed url so an unhashed <link> href can be matched to its
        // content-hashed bundled asset further down.
        const cssByUnhashedUrl = new Map();
        if (fs.existsSync(programJsonPath)) {
            try {
                const programJson = JSON.parse(fs.readFileSync(programJsonPath, 'utf8'));
                (programJson.manifest || []).forEach((entry) => {
                    if (!entry.url || !entry.path) {
                        return;
                    }
                    if (entry.type === 'js') {
                        const urlKey = entry.url.split('?')[0].replace(/^\//, '');
                        urlToDiskPath.set(urlKey, entry.path);
                        authoritativeUrlByServedPath.set(urlKey, entry.url);
                        return;
                    }
                    const cssUrl = entry.url.split('?')[0];
                    const hashed = cssUrl.match(/^(.*\/[^/]+)\.[0-9a-f]{8,}\.css$/);
                    if (hashed) {
                        const unhashedUrl = `${hashed[1]}.css`;
                        if (!cssByUnhashedUrl.has(unhashedUrl)) {
                            cssByUnhashedUrl.set(unhashedUrl, []);
                        }
                        cssByUnhashedUrl.get(unhashedUrl).push({ url: cssUrl, path: entry.path });
                    }
                });
            } catch (e) {
                this.log.warn(`A2.5: could not parse program.json for URL→path mapping: ${e.message}`);
            }
        }

        // Normalize every script src to the authoritative manifest URL when available.
        // This repairs stale query hashes from index.html fetched from the running server when the
        // local web.browser build has already emitted newer asset hashes.
        const scriptSrcRegex = /(<script[^>]+src=")([^"]+)("[^>]*>)/g;
        htmlContent = htmlContent.replace(scriptSrcRegex, (fullMatch, prefix, src, suffix) => {
            const srcPath = src.split('?')[0].replace(/^\//, '');
            if (!authoritativeUrlByServedPath.has(srcPath)) {
                return fullMatch;
            }

            const authoritativeUrl = authoritativeUrlByServedPath.get(srcPath);
            if (src === authoritativeUrl) {
                return fullMatch;
            }

            this.log.info(`A2.5: normalized script src ${src} → ${authoritativeUrl}`);
            htmlWasUpdated = true;
            return `${prefix}${authoritativeUrl}${suffix}`;
        });

        // Normalize <link rel="stylesheet"> hrefs to manifest-coherent URLs. rspack emits the
        // main CSS content-hashed under app/ while Meteor's head.html references it unhashed at
        // the web root; the runtime AssetHandler resolves assets by exact manifest URL, so each
        // stylesheet href must be rewritten to its hashed manifest URL. A stylesheet link with
        // no bundled asset at all (a foreign non-desktop build-context artifact) is pruned.
        const stylesheetLinkRegex = /<link\b[^>]*\brel="stylesheet"[^>]*>/gi;
        const rspackCssUrlRe = /^\/build-(?:chunks|assets)(?:-[^/]+)?\//;
        const stylesheetTags = htmlContent.match(stylesheetLinkRegex) || [];
        const cssLinksToPrune = [];
        let resolvableStylesheetCount = 0;
        stylesheetTags.forEach((tag) => {
            const hrefMatch = tag.match(/\bhref="([^"]+)"/i);
            if (!hrefMatch) {
                return;
            }
            const href = hrefMatch[1];
            const hrefPath = href.split('?')[0];
            if (hrefPath.startsWith('http') || hrefPath.startsWith('//')) {
                resolvableStylesheetCount += 1;
                return;
            }
            const hrefKey = hrefPath.replace(/^\//, '');
            if (fs.existsSync(path.join(meteorAppDir, hrefKey))
                || fs.existsSync(path.join(meteorAppDir, 'app', hrefKey))) {
                resolvableStylesheetCount += 1;
                return;
            }
            // Only rspack-style build-chunks/build-assets CSS gets rewritten or pruned; any
            // other unresolved stylesheet is left for injectEsm's validator to report.
            if (!rspackCssUrlRe.test(hrefPath)) {
                return;
            }
            const siblings = cssByUnhashedUrl.get(hrefPath) || [];
            if (siblings.length > 0) {
                let [chosen] = siblings;
                if (siblings.length > 1) {
                    // Multiple hashed candidates (stale duplicates) — prefer the one whose file
                    // exists, newest by mtime, mirroring the script disambiguation below.
                    chosen = siblings
                        .filter((e) => fs.existsSync(path.join(meteorAppDir, e.path)))
                        .reduce((newest, e) => {
                            if (!newest) {
                                return e;
                            }
                            const newestMtime = fs.statSync(path.join(meteorAppDir, newest.path)).mtimeMs;
                            const candidateMtime = fs.statSync(path.join(meteorAppDir, e.path)).mtimeMs;
                            return candidateMtime > newestMtime ? e : newest;
                        }, null) || siblings[0];
                }
                const newTag = tag.replace(/\bhref="[^"]+"/i, `href="${chosen.url}"`);
                htmlContent = htmlContent.split(tag).join(newTag);
                htmlWasUpdated = true;
                resolvableStylesheetCount += 1;
                this.log.info(`A2.5: resolved stylesheet ${href} → ${chosen.url} (content-hash)`);
                return;
            }
            cssLinksToPrune.push({ tag, href });
        });
        if (cssLinksToPrune.length > 0 && resolvableStylesheetCount === 0) {
            // In skipMobileBuild (dev) mode every cssLinksToPrune entry already matches
            // rspackCssUrlRe (filter at line 1109). At runtime the asar's AssetHandler in
            // skeleton/app.js:770-779 intercepts /build-chunks-*/* requests and routes them
            // via net.fetch to the running dev server, which 307s them to rspack-dev-server's
            // in-memory bundle — so an on-disk miss is by design, not a packaging bug. Same
            // dev-mode tolerance pattern already applied below for the __rspack__/client-rspack.js
            // placeholder (~line 2440) and CSS-content HTML check (~line 2502). Demote the
            // throw to a warning and keep the links in index.html so the runtime proxy can
            // deliver the real CSS.
            if (this.$.env.options.skipMobileBuild) {
                this.log.warn(
                    'A2.5: dev-mode stylesheet(s) unresolvable on disk — served at runtime'
                    + ` by the rspack dev server via the AssetHandler proxy:\n${
                        cssLinksToPrune.map((c) => `  ${c.href}`).join('\n')}`
                );
                cssLinksToPrune.length = 0;
            } else {
                const prunedList = cssLinksToPrune.map((c) => `  ${c.href}`).join('\n');
                throw new Error(
                    'A2.5: every <link rel="stylesheet"> in index.html is unresolvable — refusing'
                    + ` to package a style-less desktop build:\n${prunedList}`
                );
            }
        }
        cssLinksToPrune.forEach(({ tag, href }) => {
            htmlContent = htmlContent.split(tag).join('');
            htmlWasUpdated = true;
            this.log.info(
                `A2.5: pruned stale stylesheet link with no bundled asset: ${href} (foreign build context)`
            );
        });

        if (htmlWasUpdated) {
            fs.writeFileSync(indexHtml, htmlContent);
        }

        const srcRegex = /<script[^>]+src="([^"]+)"/g;
        const allSrcMatches = [...htmlContent.matchAll(srcRegex)];
        const missingSrcs = [];
        const nonManifestPackageSrcs = [];

        // mongo-dev-server.js is a server-only package that Meteor generates a script tag
        // for in index.html, but it doesn't produce a JS file in the web.browser build.
        const SERVER_ONLY_PACKAGES = new Set([
            '/packages/mongo-dev-server.js',
        ]);

        allSrcMatches.forEach((m) => {
            const src = m[1];
            const srcPath = src.split('?')[0];

            if (srcPath.startsWith('/__rspack__/')) {
                this.log.info(`A2.5: allowing remote-only rspack dev-server script: ${src}`);
                return;
            }

            if (SERVER_ONLY_PACKAGES.has(srcPath)) {
                this.log.info(`A2.5: skipping server-only package script: ${src}`);
                return;
            }

            // Check direct disk path (Babel/legacy builds: files at root level).
            if (fs.existsSync(path.join(meteorAppDir, srcPath))) {
                return;
            }

            // Check via manifest URL → disk path (rspack builds: files in app/ subdirectory).
            const srcKey = srcPath.replace(/^\//, '');
            if (urlToDiskPath.has(srcKey)) {
                const diskPath = urlToDiskPath.get(srcKey);
                if (fs.existsSync(path.join(meteorAppDir, diskPath))) {
                    this.log.info(`A2.5: manifest resolved ${srcPath} → ${diskPath} (rspack subdir)`);
                    return;
                }
            }

            if (urlToDiskPath.size > 0 && srcPath.startsWith('/packages/') && !urlToDiskPath.has(srcKey)) {
                this.log.info(`A2.5: pruning non-manifest package script from fetched index.html: ${src}`);
                nonManifestPackageSrcs.push(src);
                htmlWasUpdated = true;
                return;
            }

            missingSrcs.push(src);
        });

        if (nonManifestPackageSrcs.length > 0) {
            nonManifestPackageSrcs.forEach((src) => {
                const escapedSrc = src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const scriptTagRegex = new RegExp(`\\s*<script[^>]+src="${escapedSrc}"[^>]*><\\/script>\\s*`, 'g');
                htmlContent = htmlContent.replace(scriptTagRegex, '\n');
            });
            fs.writeFileSync(indexHtml, htmlContent);
        }

        if (missingSrcs.length === 0) {
            this.log.info('A2.5: hash coherence OK — all script srcs resolve to files on disk');
            return;
        }

        // Auto-repair: find root-level JS files not referenced by any script src
        const referencedSrcPaths = new Set(
            allSrcMatches.map((m) => m[1].split('?')[0].replace(/^\//, ''))
        );
        const unreferencedFiles = fs.readdirSync(meteorAppDir)
            .filter((file) => {
                if (!file.endsWith('.js')) {
                    return false;
                }
                const filePath = path.join(meteorAppDir, file);
                if (!fs.statSync(filePath).isFile()) {
                    return false;
                }
                return !referencedSrcPaths.has(file);
            });

        // Known non-bundle files that live on disk but are not referenced by script tags.
        // Exclude them when searching for a repair candidate so they don't create ambiguity.
        const KNOWN_NON_BUNDLE_FILES = new Set(['desktop-hcp.js']);
        const bundleCandidates = unreferencedFiles.filter(
            (file) => !KNOWN_NON_BUNDLE_FILES.has(file)
        );

        if (missingSrcs.length === 1 && bundleCandidates.length >= 1) {
            // Repair: rewrite the stale hash to the real bundle file on disk.
            // When multiple candidates exist (e.g. leftover from a prior build),
            // consult program.json to find the authoritative bundle filename.
            // Fall back to newest-by-mtime if program.json cannot resolve it.
            const staleSrc = missingSrcs[0];
            let realFile;
            if (bundleCandidates.length === 1) {
                ([realFile] = bundleCandidates);
            } else {
                // Multiple candidates — try program.json first
                programJsonPath = path.join(meteorAppDir, 'program.json');
                let resolvedFromManifest = null;
                if (fs.existsSync(programJsonPath)) {
                    try {
                        const programJson = JSON.parse(fs.readFileSync(programJsonPath, 'utf8'));
                        const manifestEntries = (programJson && programJson.manifest) || [];
                        // Root-level JS bundle entries have no directory separator in path
                        const manifestBundleFiles = new Set(
                            manifestEntries
                                .filter((e) => e.type === 'js' && !e.path.includes('/'))
                                .map((e) => e.path)
                        );
                        const manifestMatches = bundleCandidates.filter(
                            (f) => manifestBundleFiles.has(f)
                        );
                        if (manifestMatches.length === 1) {
                            ([resolvedFromManifest] = manifestMatches);
                            this.log.info(
                                'A2.5: resolved ambiguous candidates via'
                                + ` program.json → ${resolvedFromManifest}`
                            );
                        }
                    } catch (e) {
                        this.log.warn(
                            'A2.5: could not parse program.json for'
                            + ` disambiguation: ${e.message}`
                        );
                    }
                }
                if (resolvedFromManifest) {
                    realFile = resolvedFromManifest;
                } else {
                    // program.json unavailable or ambiguous — fall back to newest by mtime
                    realFile = bundleCandidates.reduce((newest, file) => {
                        const newestMtime = fs.statSync(path.join(meteorAppDir, newest)).mtimeMs;
                        const fileMtime = fs.statSync(path.join(meteorAppDir, file)).mtimeMs;
                        return fileMtime > newestMtime ? file : newest;
                    });
                    this.log.info(
                        `A2.5: resolved ambiguous candidates by mtime → ${realFile}`
                    );
                }
            }
            // Preserve the original query string and leading slash if present
            const queryString = staleSrc.includes('?') ? staleSrc.slice(staleSrc.indexOf('?')) : '';
            const leadingSlash = staleSrc.startsWith('/') ? '/' : '';
            const newSrc = `${leadingSlash}${realFile}${queryString}`;
            htmlContent = htmlContent.split(staleSrc).join(newSrc);
            fs.writeFileSync(indexHtml, htmlContent);
            this.log.info(`A2.5: auto-repaired stale hash — replaced ${staleSrc} with ${newSrc}`);
        } else {
            const srcList = missingSrcs.join('\n');
            throw new Error(
                `A2.5: ${missingSrcs.length} script src(s) missing on disk,`
                + ` ${bundleCandidates.length} unreferenced JS file(s) found — cannot auto-repair:\n${srcList}`
            );
        }
    }

    /**
     * Injects Meteor.isDesktop
     */
    injectIsDesktop() {
        this.log.info('injecting isDesktop');

        let manifestJsonPath = this.$.env.paths.meteorApp.legacyBuildProgramJson;
        if (this.indexHTMLstrategy === this.indexHTMLStrategies.INDEX_FROM_RUNNING_SERVER) {
            manifestJsonPath = this.$.env.paths.meteorApp.webBrowserProgramJson;
        }

        try {
            const { manifest } = JSON.parse(
                fs.readFileSync(manifestJsonPath, 'utf8')
            );
            let injected = false;
            let injectedStartupDidComplete = false;
            let result = null;

            // We will search in every .js file in the manifest.
            // We could probably detect whether this is a dev or production build and only search in
            // the correct files, but for now this should be fine.
            manifest.forEach((file) => {
                if (file.type !== 'js') {
                    return;
                }
                const filePath = join(this.$.env.paths.electronApp.meteorApp, file.path);
                let fileContents;
                try {
                    fileContents = fs.readFileSync(filePath, 'utf8');
                } catch (e) {
                    throw new Error(`injectIsDesktop: cannot read ${file.path}: ${e.message}`);
                }
                const original = fileContents;
                result = this.injector.processFileContents(fileContents);

                ({ fileContents } = result);
                injectedStartupDidComplete = result.injectedStartupDidComplete ? true : injectedStartupDidComplete;
                injected = result.injected ? true : injected;

                // Only write if content was modified (FIX 7: skip unchanged files)
                if (fileContents !== original) {
                    try {
                        fs.writeFileSync(filePath, fileContents);
                    } catch (e) {
                        throw new Error(`injectIsDesktop: cannot write ${file.path}: ${e.message}`);
                    }
                }
            });

            if (!injected) {
                throw new Error('error injecting isDesktop global var — pattern not found in any manifest JS file');
            }
            if (!injectedStartupDidComplete) {
                throw new Error(
                    'error injecting isDesktop for startupDidComplete — pattern not found in any manifest JS file'
                );
            }
        } catch (e) {
            this.log.error('error occurred while injecting isDesktop: ', e);
            throw e;
        }
        this.log.info('injected successfully');
    }

    /**
     * Patches Meteor 3.x JS bundles for Electron compatibility.
     *
     * Strategy: scripts run as CLASSIC (not type="module") to preserve shared global scope.
     * Meteor packages assume a single shared global scope — converting to type="module" enforces
     * strict mode, which breaks bare global assignments like `CollectionExtensions = {}` and
     * `WebAppLocalServer = {}` with ReferenceError. Classic scripts share window as global scope.
     *
     * To avoid the SyntaxError that `import.meta` causes in classic scripts, this method
     * replaces all `import.meta` occurrences with an inline polyfill `({url: location.href})`.
     *
     * This method applies the following patches:
     * 1. Fix global object references: `var global = this;` → `var global = window;`
     * 2. Fix IIFE calls: `}).call(this)` → `}).call(this || window)`
     * 3. Polyfill import.meta: `import.meta` → `({url: location.href})`
     * 4. Inject setImmediate polyfill into index.html (Meteor relies on setImmediate)
     */
    async injectEsm() {
        console.log('===== PATCH 2b: injectEsm called =====');
        this.log.info('applying native ESM patches for Meteor 3.x compatibility');
        const meteorAppDir = this.$.env.paths.electronApp.meteorApp;
        const packagesDir = path.join(meteorAppDir, 'packages');
        const appDir = path.join(meteorAppDir, 'app');
        const dynamicDir = path.join(meteorAppDir, 'dynamic');
        const indexHtml = this.$.env.paths.electronApp.meteorAppIndex;
        let totalJsPatchedCount = 0;

        // PATCH 1: Fix global object reference in ALL packages
        // In ES modules, `this` at the top level is undefined, so we need to use `window`.
        // Almost all Meteor packages start with `var global = this;` which shadows the global object
        // with undefined in ESM. We must patch this in ALL files.
        try {
            const patchTargets = [
                {
                    dirPath: packagesDir,
                    label: 'packages/',
                    replaceBarePackageAssign: false,
                    replaceAppSafeInit: false,
                    logMessage: 'fixed global assignments and IIFEs'
                },
                {
                    dirPath: appDir,
                    label: 'app/',
                    replaceBarePackageAssign: true,
                    replaceAppSafeInit: true,
                    logMessage: 'fixed strict mode globals and meteorInstall'
                },
                {
                    dirPath: dynamicDir,
                    label: 'dynamic/',
                    replaceBarePackageAssign: false,
                    replaceAppSafeInit: false,
                    logMessage: 'fixed dynamic import.meta and global compatibility issues'
                }
            ];

            patchTargets.forEach((target) => {
                const jsFiles = collectJavaScriptFilesRecursive(target.dirPath);
                let patchedCount = 0;

                jsFiles.forEach((filePath) => {
                    const orig = fs.readFileSync(filePath, 'utf8');
                    const patched = patchClientBundleJs(
                        orig,
                        target.replaceBarePackageAssign,
                        target.replaceAppSafeInit
                    );
                    if (patched !== orig) {
                        fs.writeFileSync(filePath, patched);
                        patchedCount += 1;
                    }
                });

                if (patchedCount > 0) {
                    this.log.info(`patched ${patchedCount} files in ${target.label}: ${target.logMessage}`);
                }
                totalJsPatchedCount += patchedCount;
            });

            // PATCH: Fix root-level combined bundle (Meteor 3.x puts all package JS into a single
            // hash-named file at the meteorApp root, e.g. a1b2c3.js). This file is missed by the
            // packages/ and app/ scans above, so .call(this) patterns remain unpatched.
            const rootFiles = fs.readdirSync(meteorAppDir);
            let rootPatchedCount = 0;
            // Cache final content for each root JS file (FIX 6: avoid re-reading in validation)
            const rootContentCache = new Map();

            rootFiles.forEach((file) => {
                if (!file.endsWith('.js')) {
                    return;
                }
                const filePath = path.join(meteorAppDir, file);
                if (!fs.statSync(filePath).isFile()) {
                    return;
                }
                const orig = fs.readFileSync(filePath, 'utf8');
                const patchedContent = patchClientBundleJs(orig, true, false);
                if (patchedContent !== orig) {
                    fs.writeFileSync(filePath, patchedContent);
                    rootPatchedCount += 1;
                }
                // Cache final content to avoid re-read in validation (FIX 6)
                rootContentCache.set(filePath, patchedContent);
            });

            if (rootPatchedCount > 0) {
                this.log.info(`patched ${rootPatchedCount} root-level JS files: fixed global assignments and IIFEs`);
            }
            totalJsPatchedCount += rootPatchedCount;

            if (totalJsPatchedCount === 0) {
                throw new Error(
                    'injectEsm: patched 0 JS files across packages/, app/, and root — '
                    + 'build output structure may have changed, ESM patches were not applied'
                );
            }

            if (rootPatchedCount === 0) {
                this.log.warn(
                    'injectEsm: patched 0 root-level JS files — '
                    + 'build has no combined root bundle (JS split across packages/ and app/); '
                    + 'this is normal for some Meteor 3.x builds'
                );
            }

            // VALIDATION: residual scan — ensure no files still have unpatched patterns
            const residualErrors = [];
            const residualTargets = [
                { dirPath: packagesDir, checkBarePackageAssign: false },
                { dirPath: appDir, checkBarePackageAssign: true },
                { dirPath: dynamicDir, checkBarePackageAssign: false }
            ];
            residualTargets.forEach((target) => {
                collectJavaScriptFilesRecursive(target.dirPath).forEach((filePath) => {
                    const content = fs.readFileSync(filePath, 'utf8');
                    if (hasResidualClientEsmPatterns(content, target.checkBarePackageAssign)) {
                        residualErrors.push(filePath);
                    }
                });
            });
            // Validate root-level files using cached content (FIX 6: no re-read)
            rootContentCache.forEach((content, filePath) => {
                if (hasResidualClientEsmPatterns(content, true)) {
                    residualErrors.push(filePath);
                }
            });
            if (residualErrors.length > 0) {
                const errList = residualErrors.join('\n');
                const errMsg = `injectEsm: ${residualErrors.length} JS file(s) with residual patterns:\n${errList}`;
                throw new Error(errMsg);
            }
        } catch (e) {
            this.log.error(`error patching global reference in packages: ${e.message}`);
            throw e;
        }

        // PATCH 2: Inject setImmediate polyfill into index.html.
        // Scripts run as CLASSIC (not type="module") to preserve shared global scope.
        // Meteor packages use bare global assignments (CollectionExtensions = {}, etc.)
        // that throw ReferenceError in strict module context. Classic scripts share one
        // global scope, allowing cross-script global access. import.meta was polyfilled
        // inline in each JS file (PATCH 1 above), so type="module" is not needed.
        try {
            let htmlContent = fs.readFileSync(indexHtml, 'utf8');

            // Inject setImmediate polyfill — Meteor relies on setImmediate which is a
            // Node.js global not available in the browser/Electron renderer by default.
            const setImmediatePolyfill = `<script>
// setImmediate polyfill for Meteor 3.x
window.setImmediate = window.setImmediate || function(f) { return setTimeout(f, 0) };
window.clearImmediate = window.clearImmediate || function(i) { clearTimeout(i) };
</script>
`;
            // Insert before the first script tag
            if (!htmlContent.includes('window.setImmediate')) {
                htmlContent = htmlContent.replace(/<script/i, `${setImmediatePolyfill}<script`);
                this.log.info('injected setImmediate polyfill');
            }

            // Inject desktop-hcp.js loader before Meteor scripts.
            // /cordova.js is the legacy alias for /desktop-hcp.js served by WwwHandler.
            // This defines WebAppLocalServer globally before meteor.js loads.
            if (!htmlContent.includes('/cordova.js') && !htmlContent.includes('/desktop-hcp.js')) {
                const hcpTag = '<script src="/cordova.js"></script>\n';
                htmlContent = htmlContent.replace(
                    /<script\b(?=[^>]*\bsrc=)[^>]*>/i,
                    `${hcpTag}$&`
                );
                this.log.info('injected desktop-hcp.js loader script tag (/cordova.js)');
            }

            // PATCH 2b: Inject rspack bundle and all chunks (JS/CSS) for Desktop builds.
            const projectRoot = this.$.env.paths.meteorApp.root;
            const rspackCtx = this.$.env.paths.meteorApp.rspack;

            // Probe v2.x-preferred (METEOR_LOCAL_DIR-derived) AND v1.x fallback contexts.
            // First found wins. Dedupe in case rspackCtx.buildContext === '_build'
            // (v1.x defaults). See rspack.config.js:247-261 for the upstream algorithm.
            const candidateBuildDirs = [...new Set([rspackCtx.buildContext, '_build'])]
                .map((ctx) => path.join(projectRoot, ctx));
            const buildTypes = ['main-prod', 'main-dev'];
            let activeBuildDir = null;
            let sourceJs = null;

            for (let i = 0; i < candidateBuildDirs.length && !sourceJs; i += 1) {
                for (let j = 0; j < buildTypes.length; j += 1) {
                    const candidate = path.join(candidateBuildDirs[i], buildTypes[j], 'client-rspack.js');
                    if (fs.existsSync(candidate)) {
                        activeBuildDir = path.join(candidateBuildDirs[i], buildTypes[j]);
                        sourceJs = candidate;
                        break;
                    }
                }
            }

            if (!activeBuildDir) {
                const probedList = candidateBuildDirs
                    .map((d) => `${d}/{main-prod,main-dev}/client-rspack.js`)
                    .join(', ');
                throw new Error(
                    `injectEsm: no rspack client bundle found. Probed: ${probedList}. `
                    + 'If you set Meteor.buildContext or RSPACK_BUILD_CONTEXT, export it '
                    + 'before invoking meteor-desktop.'
                );
            }

            {
                const rspackDir = path.join(meteorAppDir, '__rspack__');
                const rspackClientDest = path.join(rspackDir, 'client-rspack.js');

                try {
                    // 1. Copy main bundle
                    let js = fs.readFileSync(sourceJs, 'utf8');
                    js = patchClientBundleJs(js, false, false);
                    js = js.replace(
                        /\bmodule\.exports\s*=\s*\{\s*\}/g,
                        '(typeof module!=="undefined"&&(module.exports={}))'
                    );
                    if (!fs.existsSync(rspackDir)) fs.mkdirSync(rspackDir, { recursive: true });
                    fs.writeFileSync(rspackClientDest, js);

                    // 2. Resolve and Bundle Chunks (Disk + Network Scraper)

                    // Identify Rspack's generated index.html if it exists to scrape its chunks too
                    let rspackHtmlContent = '';
                    const rspackIndexHtml = path.join(activeBuildDir, 'index.html');
                    if (fs.existsSync(rspackIndexHtml)) {
                        this.log.info(
                            `injectEsm: scraping additional chunks from ${rspackIndexHtml}`
                        );
                        rspackHtmlContent = fs.readFileSync(rspackIndexHtml, 'utf8');
                    }

                    const combinedHtmlForScraping = `${htmlContent}\n${rspackHtmlContent}`;
                    // rspack v2.x (rspack.config.js:247-261) derives chunk/asset
                    // directory names by suffixing path.basename(METEOR_LOCAL_DIR):
                    // dev sees '-local', prod desktop sees '-local-desktop'. v1.x
                    // consumers emit the bare 'build-chunks/' name. RSPACK_CHUNK_URL_RE
                    // admits both shapes plus the canonical '__rspack__/' prefix so
                    // every scraped asset is copied to disk and survives the A2.5
                    // hash-coherence gate.
                    // Index the Meteor bundle's program.json: every manifest url (assets
                    // already bundled under app/ and served by the runtime AssetHandler) and a
                    // map from unhashed CSS url → its content-hashed sibling. rspack's
                    // index.html references the main CSS unhashed but it is bundled hashed.
                    const bundledManifestUrls = new Set();
                    const cssByUnhashedUrl = new Map();
                    const pjForChunks = path.join(meteorAppDir, 'program.json');
                    if (fs.existsSync(pjForChunks)) {
                        try {
                            const pjm = JSON.parse(fs.readFileSync(pjForChunks, 'utf8'));
                            (pjm.manifest || []).forEach((e) => {
                                if (!e.url) {
                                    return;
                                }
                                const mUrl = e.url.split('?')[0];
                                bundledManifestUrls.add(mUrl);
                                const hashed = mUrl.match(/^(.*\/[^/]+)\.[0-9a-f]{8,}\.css$/);
                                if (hashed) {
                                    const unhashedUrl = `${hashed[1]}.css`;
                                    if (!cssByUnhashedUrl.has(unhashedUrl)) {
                                        cssByUnhashedUrl.set(unhashedUrl, []);
                                    }
                                    cssByUnhashedUrl.get(unhashedUrl).push(mUrl);
                                }
                            });
                        } catch (e) {
                            this.log.warn(`injectEsm: could not parse program.json for chunk skip-set: ${e.message}`);
                        }
                    }

                    // Resolve scraped chunk URLs. rspack's index.html references the main CSS
                    // unhashed (/build-chunks-local-desktop/main.css) — rewrite it to the
                    // content-hashed manifest url so the scraper, the A2.7 gate, the injected
                    // <link> tag and the runtime AssetHandler all point at the real bundled
                    // asset under app/. Drop a CSS chunk url that resolves to no asset at all.
                    const chunksRefs = (combinedHtmlForScraping.match(RSPACK_CHUNK_URL_RE) || [])
                        .map((u) => u.split('?')[0])
                        .map((u) => {
                            if (!u.endsWith('.css') || bundledManifestUrls.has(u)) {
                                return u;
                            }
                            const siblings = cssByUnhashedUrl.get(u);
                            if (siblings && siblings.length > 0) {
                                this.log.info(`injectEsm: resolved css chunk ${u} → ${siblings[0]} (content-hash)`);
                                return siblings[0];
                            }
                            const rel = u.replace(/^\//, '');
                            if (fs.existsSync(path.join(meteorAppDir, rel))
                                || fs.existsSync(path.join(meteorAppDir, 'app', rel))) {
                                return u;
                            }
                            this.log.warn(`injectEsm: dropping unresolvable css chunk url ${u} (no bundled asset)`);
                            return null;
                        })
                        .filter((u) => u !== null);

                    const port = this.$.env.options.port || 3000;
                    const rspackPort = parseInt(process.env.RSPACK_DEVSERVER_PORT, 10) || 8097;
                    const downloadedChunks = new Set();

                    for (let i = 0; i < chunksRefs.length; i += 1) {
                        const chunkUrl = chunksRefs[i];
                        const cleaned = chunkUrl.replace(/^\//, '');
                        const localPath = path.join(meteorAppDir, cleaned);
                        const appLocalPath = path.join(meteorAppDir, 'app', cleaned);
                        const diskSource = path.join(activeBuildDir, cleaned);

                        // bundledManifestUrls covers the URL-registered case (added by v6.0.8);
                        // appLocalPath covers an orphan-bundled file at app/<rel> whose URL
                        // is absent from program.json but admitted by the chunksRefs validator
                        // above. Together they ensure no redundant root-level copy regardless
                        // of how the file reached app/.
                        if (!bundledManifestUrls.has(chunkUrl)
                            && !fs.existsSync(localPath)
                            && !fs.existsSync(appLocalPath)) {
                            if (!fs.existsSync(path.dirname(localPath))) {
                                fs.mkdirSync(path.dirname(localPath), { recursive: true });
                            }

                            // Rspack writes CSS/JS chunks to public/ (client output dir),
                            // not to the resolved buildContext (e.g. _build/, _build-local-desktop/).
                            // Check public/ as a fallback disk source.
                            const publicSource = path.join(projectRoot, 'public', cleaned);

                            if (fs.existsSync(diskSource)) {
                                fs.copyFileSync(diskSource, localPath);
                                downloadedChunks.add(chunkUrl);
                            } else if (fs.existsSync(publicSource)) {
                                fs.copyFileSync(publicSource, localPath);
                                this.log.info(
                                    `injectEsm: copied chunk from public/: ${chunkUrl}`
                                );
                                downloadedChunks.add(chunkUrl);
                            } else {
                                // Scrape from local server (Dev mode where assets are in memory)
                                // Try Meteor port first, then Rspack port (for build-chunks)
                                const portsToTry = [port, rspackPort];
                                let downloaded = false;
                                // Meteor's dev server returns HTTP 200 + text/html (a SPA
                                // error page) for paths it does not serve. Writing that
                                // body under a .css/.js path silently contaminates the
                                // asar. A3.5 Check 4 (~lines 2438-2491) catches it
                                // post-hoc via magic-byte scan; this pre-flight guard
                                // keeps the bad bytes off disk and produces a precise
                                // port + content-type diagnostic on rejection.
                                let expectedCt = null;
                                if (chunkUrl.endsWith('.css')) {
                                    expectedCt = 'css';
                                } else if (chunkUrl.endsWith('.js')) {
                                    expectedCt = 'javascript';
                                }

                                for (let j = 0; j < portsToTry.length; j += 1) {
                                    const p = portsToTry[j];
                                    try {
                                        // Use localhost instead of 127.0.0.1 to avoid issue with node/rspack listening on [::1]
                                        const fullUrl = `http://localhost:${p}${chunkUrl}`;
                                        // eslint-disable-next-line no-await-in-loop
                                        const res = await fetch(fullUrl);
                                        if (res.ok) {
                                            const ct = (res.headers.get('content-type') || '').toLowerCase();
                                            if (expectedCt && !ct.includes(expectedCt)) {
                                                this.log.warn(
                                                    `injectEsm: ${fullUrl} returned content-type "${ct}"`
                                                    + ` — expected ${expectedCt}; not writing to ${localPath}`
                                                );
                                                // eslint-disable-next-line no-continue
                                                continue;
                                            }
                                            // eslint-disable-next-line no-await-in-loop
                                            const buffer = Buffer.from(await res.arrayBuffer());
                                            fs.writeFileSync(localPath, buffer);
                                            this.log.info(`injectEsm: downloaded chunk from ${fullUrl}`);
                                            downloadedChunks.add(chunkUrl);
                                            downloaded = true;
                                            break;
                                        }
                                    } catch {
                                        // Ignore fetch error and try next port
                                    }
                                }
                                if (!downloaded) {
                                    this.log.warn(
                                        `injectEsm: could not download chunk ${chunkUrl} from ports ${portsToTry}`
                                    );
                                }
                            }
                        } else {
                            downloadedChunks.add(chunkUrl);
                        }
                    }

                    // 2.5: Inject identified CSS chunks into head
                    const cssChunks = chunksRefs.filter((u) => u.endsWith('.css'));
                    cssChunks.forEach((cssUrl) => {
                        const cssTag = `    <link href="${cssUrl}" rel="stylesheet">\n`;
                        if (!htmlContent.includes(cssUrl)) {
                            htmlContent = htmlContent.replace(/<\/head>/i, `${cssTag}</head>`);
                            this.log.info(
                                `injectEsm: injected CSS chunk tag for ${cssUrl}`
                            );
                        }
                    });

                    // GATEWAY CHECK: Verify all discovered Rspack assets are in the build.
                    // Assets already in the program.json manifest are bundled (served from app/
                    // by the runtime AssetHandler) — skip them; only genuinely absent assets fail.
                    chunksRefs.forEach((u) => {
                        if (bundledManifestUrls.has(u)) {
                            return;
                        }
                        const rel = u.replace(/^\//, '');
                        if (fs.existsSync(path.join(meteorAppDir, rel))
                            || fs.existsSync(path.join(meteorAppDir, 'app', rel))) {
                            return;
                        }
                        const errorMsg = `A2.7: rspack asset ${u} missing from build`
                            + ' after scraper pass. HCP will fail.';
                        throw new Error(errorMsg);
                    });

                    // 3. Inject the rspack main bundle as an eager <script> ONLY when the Meteor
                    // bundle does not already link it. Under @meteorjs/rspack v2 the Meteor bundle
                    // (app/app.js) bundles the client-rspack graph as a module AND executes it via
                    // `module.link('./client-rspack.js')` — web prod ships app.js alone and runs the
                    // whole graph. A second <script src="/__rspack__/client-rspack.js"> then
                    // re-evaluates the ENTIRE client bundle: duplicate DDP logins, duplicate Tracker
                    // autoruns, and the Login component remounting to the first step after the
                    // security token is pasted (incident 2026-07-10, yourdna.family frontend). Detect
                    // the link in the on-disk Meteor bundle and skip the redundant tag; the
                    // client-rspack.js file, its lazy chunks and manifest entry stay for chunk
                    // loading (and the A3.5 real-bundle gate). If the Meteor bundle does NOT link it
                    // (older pipelines where app.js is a thin shim), inject the tag as before.
                    const meteorBundlePaths = [
                        path.join(meteorAppDir, 'app', 'app.js'),
                        path.join(meteorAppDir, 'app.js')
                    ];
                    let meteorBundleLinksRspack = false;
                    for (let bi = 0; bi < meteorBundlePaths.length && !meteorBundleLinksRspack; bi += 1) {
                        const bundlePath = meteorBundlePaths[bi];
                        if (fs.existsSync(bundlePath)
                            && /module\.link\((['"])\.\/client-rspack\.js\1/.test(fs.readFileSync(bundlePath, 'utf8'))) {
                            meteorBundleLinksRspack = true;
                        }
                    }
                    const tag = '<script src="/__rspack__/client-rspack.js"></script>';
                    if (meteorBundleLinksRspack) {
                        this.log.info(
                            'injectEsm: skipped redundant /__rspack__/client-rspack.js <script> — '
                            + 'Meteor bundle already links the graph via module.link'
                        );
                    } else if (!htmlContent.includes('/__rspack__/client-rspack.js')) {
                        htmlContent = htmlContent.replace(/<\/body>/i, `${tag}\n</body>`);
                    }

                    // 4. Update program.json manifest for ALL chunks + main rspack bundle
                    const pjPath = path.join(meteorAppDir, 'program.json');
                    if (fs.existsSync(pjPath)) {
                        const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
                        pj.manifest = pj.manifest || [];

                        // Include discovered chunks AND the main rspack bundle itself.
                        // chunksRefs is built from HTML scraping which happens before the
                        // main bundle tag is injected, so it is never in chunksRefs.
                        const allRspackUrls = [...chunksRefs];
                        const mainBundleUrl = '/__rspack__/client-rspack.js';
                        if (!allRspackUrls.includes(mainBundleUrl)) {
                            allRspackUrls.push(mainBundleUrl);
                        }

                        allRspackUrls.forEach((u) => {
                            if (pj.manifest.some((e) => e.url === u)) {
                                return;
                            }
                            // Probe root-level first, then app/<rel>: the scraper write
                            // block above skips when an app/-relative copy already exists,
                            // so for those URLs the authoritative on-disk file lives under
                            // app/ and the manifest entry must point there.
                            const cleanedU = u.replace(/^\//, '');
                            const rootCandidate = path.join(meteorAppDir, cleanedU);
                            const appCandidate = path.join(meteorAppDir, 'app', cleanedU);
                            let resolvedPath = null;
                            if (fs.existsSync(rootCandidate)) {
                                resolvedPath = rootCandidate;
                            } else if (fs.existsSync(appCandidate)) {
                                resolvedPath = appCandidate;
                            }
                            if (!resolvedPath) {
                                return;
                            }
                            pj.manifest.push({
                                path: path.relative(meteorAppDir, resolvedPath),
                                where: 'client',
                                type: u.endsWith('.css') ? 'css' : 'js',
                                cacheable: true,
                                url: u,
                                size: fs.statSync(resolvedPath).size
                            });
                        });
                        fs.writeFileSync(pjPath, JSON.stringify(pj, null, 4));
                    }

                    // 5. Wrap module.link calls for all JS files to prevent crashes from missing HTML templates
                    const patchModuleLink = (filePath) => {
                        if (fs.existsSync(filePath)) {
                            let content = fs.readFileSync(filePath, 'utf8');
                            if (content.includes('module.link')) {
                                content = content.replace(
                                    /(module\.link\(['"][^'"]+\.html['"][^)]*\);?)/g,
                                    'try { $1 } catch (e) { /* silence missing template */ }'
                                );
                                fs.writeFileSync(filePath, content);
                            }
                        }
                    };

                    const jsFiles = (function findJs(dir) {
                        let res = [];
                        if (!fs.existsSync(dir)) return res;
                        const list = fs.readdirSync(dir);
                        for (let i = 0; i < list.length; i += 1) {
                            const file = path.join(dir, list[i]);
                            const stat = fs.statSync(file);
                            if (stat && stat.isDirectory()) {
                                res = res.concat(findJs(file));
                            } else if (file.endsWith('.js')) {
                                res.push(file);
                            }
                        }
                        return res;
                    }(meteorAppDir));

                    jsFiles.forEach((f) => patchModuleLink(f));
                } catch (e) {
                    this.log.error(`injectEsm: Rspack asset bundling failed: ${e.message}`);
                    throw e;
                }
            }

            fs.writeFileSync(indexHtml, htmlContent);
            this.log.info(
                'patched index.html: setImmediate polyfill injected, scripts kept as classic'
            );

            // VALIDATION: verify every script src references a file that exists on disk
            const programJsonPath = path.join(meteorAppDir, 'program.json');
            const urlToDiskPath = new Map();
            if (fs.existsSync(programJsonPath)) {
                try {
                    const programJson = JSON.parse(fs.readFileSync(programJsonPath, 'utf8'));
                    (programJson.manifest || []).forEach((entry) => {
                        if (entry.url && entry.path && entry.type === 'js') {
                            const urlKey = entry.url.split('?')[0].replace(/^\//, '');
                            urlToDiskPath.set(urlKey, entry.path);
                        }
                    });
                } catch (e) {
                    this.log.warn(`injectEsm: could not parse program.json for URL→path mapping: ${e.message}`);
                }
            }

            const srcRegex = /<script[^>]+src="([^"]+)"/g;
            const missingSrcs = [];
            const allSrcMatches = [...htmlContent.matchAll(srcRegex)];

            // mongo-dev-server.js is a server-only package — skip it.
            const SERVER_ONLY_PACKAGES = new Set([
                '/packages/mongo-dev-server.js',
            ]);

            allSrcMatches.forEach((m) => {
                const src = m[1];
                // Strip query string (e.g. ?meteor_js_resource=true) before checking disk
                const srcPath = src.split('?')[0];
                // /cordova.js is served dynamically by WwwHandler — not a static file on disk
                if (srcPath === '/cordova.js') return;
                if (srcPath.startsWith('/__rspack__/')) return;

                if (SERVER_ONLY_PACKAGES.has(srcPath)) {
                    this.log.info(`injectEsm: skipping server-only package script: ${src}`);
                    return;
                }

                if (fs.existsSync(path.join(meteorAppDir, srcPath))) {
                    return;
                }

                const srcKey = srcPath.replace(/^\//, '');
                if (urlToDiskPath.has(srcKey)) {
                    const diskPath = urlToDiskPath.get(srcKey);
                    if (fs.existsSync(path.join(meteorAppDir, diskPath))) {
                        this.log.info(`injectEsm: manifest resolved ${srcPath} → ${diskPath} (rspack subdir)`);
                        return;
                    }
                }

                if (urlToDiskPath.size > 0 && srcPath.startsWith('/packages/') && !urlToDiskPath.has(srcKey)) {
                    this.log.info(`injectEsm: skipping non-manifest package script pruned by A2.5: ${src}`);
                    return;
                }

                missingSrcs.push(src);
            });

            // 7. VALIDATE: verify every link href references a file that exists on disk
            const hrefRegex = /<link[^>]+href="([^"]+)"/g;
            const allHrefMatches = [...htmlContent.matchAll(hrefRegex)];
            allHrefMatches.forEach((m) => {
                const href = m[1];
                const hrefPath = href.split('?')[0];

                // Skip external links
                if (hrefPath.startsWith('http') || hrefPath.startsWith('//')) return;

                // In skipMobileBuild (dev) mode, /build-chunks-*/* and /__rspack__/* links
                // are served at runtime by the rspack dev server via the AssetHandler proxy
                // (skeleton/app.js:770-779) — not on disk by design, mirroring A2.5's
                // dev-mode tolerance above. Same accommodation as the script-src loop
                // already grants /__rspack__/ unconditionally at line 1966.
                if (this.$.env.options.skipMobileBuild
                    && (RSPACK_CHUNK_PATH_RE.test(hrefPath.replace(/^\//, ''))
                        || hrefPath.startsWith('/__rspack__/'))) {
                    this.log.info(`injectEsm: allowing dev-mode runtime-resolved link: ${href}`);
                    return;
                }

                const basePaths = [
                    path.join(meteorAppDir, hrefPath.replace(/^\//, '')),
                    path.join(meteorAppDir, 'app', hrefPath.replace(/^\//, ''))
                ];
                const extensions = ['', '.png', '.ico', '.jpg', '.svg', '.gif'];

                let foundOnDisk = false;
                for (let j = 0; j < basePaths.length; j += 1) {
                    for (let k = 0; k < extensions.length; k += 1) {
                        if (fs.existsSync(basePaths[j] + extensions[k])) {
                            foundOnDisk = true;
                            break;
                        }
                    }
                    if (foundOnDisk) break;
                }

                if (!foundOnDisk) {
                    missingSrcs.push(`LINK: ${href} (tried ${basePaths[0]} and fallback paths)`);
                }
            });

            if (missingSrcs.length > 0) {
                // A2.5 (validateHashCoherence) should have caught and repaired any stale hashes
                // before injectEsm runs. If we reach here, something went wrong after A2.5.
                const srcList = missingSrcs.join('\n');
                throw new Error(
                    `injectEsm: ${missingSrcs.length} script/link asset(s) missing on disk`
                    + ` after A2.5 hash coherence gate — cannot proceed:\n${srcList}`
                );
            }
        } catch (e) {
            this.log.error(`error patching index.html for ESM: ${e.message}`);
            throw e;
        }
    }

    /**
     * Builds, modifies and copies the meteor app to electron app.
     */
    async build() {
        this.log.info('checking for any mobile platform');
        try {
            await this.checkPreconditions();
        } catch (e) {
            this.log.error('error occurred during checking preconditions: ', e);
            process.exit(1);
        }

        // Clean every candidate rspack build dir to prevent stale dev artifacts from
        // contaminating the prod build. Under @meteorjs/rspack@^2.x the dir name is
        // METEOR_LOCAL_DIR-derived (e.g. _build-local-desktop/), under @1.x it is the
        // fixed _build/; iterate both so v1→v2 transitions don't orphan a stale tree.
        // Meteor's production build regenerates <buildContext>/main-prod/ fresh during
        // buildMobileTarget().
        // IMPORTANT: Only clean when we will run buildMobileTarget() (i.e. skipMobileBuild
        // is false). In skipMobileBuild mode the running dev server owns
        // <buildContext>/main-dev/ — deleting it crashes the dev server and leaves
        // copyBuild() with a broken/incomplete web.browser output.
        if (!this.$.env.options.skipMobileBuild) {
            const { rspack } = this.$.env.paths.meteorApp;
            const candidateDirs = [...new Set([rspack.buildContext, '_build'])]
                .map((ctx) => ({ ctx, dir: path.join(this.$.env.paths.meteorApp.root, ctx) }))
                .filter(({ dir }) => fs.existsSync(dir));
            for (let i = 0; i < candidateDirs.length; i += 1) {
                const { ctx, dir } = candidateDirs[i];
                const devArtifacts = [
                    path.join(dir, 'main-dev', 'server-meteor.js'),
                    path.join(dir, 'main-dev', 'client-meteor.js'),
                    path.join(dir, 'test', 'server-meteor.js'),
                    path.join(dir, 'test', 'client-meteor.js')
                ].filter((p) => fs.existsSync(p));
                if (devArtifacts.length > 0) {
                    this.log.error(`refusing to wipe ${ctx}/ — dev-server rspack artifacts present:`);
                    devArtifacts.forEach((p) => {
                        this.log.error(`  ${path.relative(this.$.env.paths.meteorApp.root, p)}`);
                    });
                    this.log.error('a parallel `meteor run` (or `npm run start`) would be crashed by the wipe.');
                    this.log.error(`stop the dev server and remove ${ctx}/main-dev and ${ctx}/test, then retry.`);
                    process.exit(1);
                }
                try {
                    // eslint-disable-next-line no-await-in-loop
                    await this.$.utils.rmWithRetries('-rf', dir);
                    this.log.info(`cleaned ${ctx}/ directory to prevent stale rspack artifacts`);
                } catch (e) {
                    this.log.warn(`failed to clean ${ctx}/ directory: ${e.message} — continuing build`);
                }
            }
        }

        this.log.info('building meteor app');

        if (!this.$.env.options.skipMobileBuild) {
            try {
                await this.buildMobileTarget();
            } catch (reason) {
                switch (reason) {
                    case 'timeout':
                        this.log.error(
                            'timeout while building, log has been written to meteor.log'
                        );
                        break;
                    case 'error':
                        this.log.error(
                            'build was terminated by meteor-desktop as some errors were reported to stderr, you '
                            + 'should see it above, also check meteor.log for more info, to ignore it use the '
                            + '--ignore-stderr "<string>"'
                        );
                        break;
                    case 'errorInApp':
                        this.log.error(
                            'your meteor app has errors - look into meteor.log for more'
                            + ' info'
                        );
                        break;
                    case 'port':
                        this.log.error(
                            'your port 3080 is currently used (you probably have this or other '
                            + 'meteor project running?), use `-t` or `--meteor-port` to use '
                            + 'different port while building'
                        );
                        break;
                    case 'exit':
                        this.log.error(
                            'meteor cmd exited unexpectedly, log has been written to meteor.log'
                        );
                        break;
                    case 'copy':
                        this.log.error(
                            'error encountered when copying the build'
                        );
                        break;
                    default:
                        this.log.error('error occurred during building mobile target', reason);
                }
                if (this.mobilePlatform) {
                    await this.removeMobilePlatform(this.mobilePlatform);
                }
                process.exit(1);
            }
        } else {
            this.indexHTMLstrategy = this.chooseStrategy();
            try {
                await this.copyBuild();
            } catch {
                process.exit(1);
            }
        }

        try {
            this.validateHashCoherence();
        } catch (e) {
            this.log.error(`A2.5 hash coherence gate failed: ${e.message}`);
            throw e;
        }
        this.$.electronApp.validationGatesPassed.push('A2.5 hash coherence');

        try {
            this.injectIsDesktop();
        } catch (e) {
            this.log.error(`injectIsDesktop failed: ${e.message}`);
            throw e;
        }
        this.$.electronApp.validationGatesPassed.push('injectIsDesktop');

        try {
            await this.injectEsm();
        } catch (e) {
            this.log.error(`injectEsm failed: ${e.message}`);
            throw e;
        }

        try {
            this.changeDdpUrl();
        } catch (e) {
            this.log.error(`changeDdpUrl failed: ${e.message}`);
            throw e;
        }

        try {
            this.validateRuntimeConfigUrls();
        } catch (e) {
            this.log.error(`A2.6 runtime-config URL validation failed: ${e.message}`);
            throw e;
        }
        this.$.electronApp.validationGatesPassed.push('A2.6 runtime-config URLs');

        this.stripSourceMaps();

        try {
            await this.packToAsar();
        } catch (e) {
            this.log.error('error while packing meteor app to asar');
            throw e;
        }

        try {
            this.validateMeteorAsar();
        } catch (e) {
            this.log.error(`A3 meteor asar validation failed: ${e.message}`);
            throw e;
        }
        this.$.electronApp.validationGatesPassed.push('A3 meteor asar');

        try {
            this.validateManifestAssetCoherence();
        } catch (e) {
            this.log.error(`A3.5 manifest-asset coherence gate failed: ${e.message}`);
            throw e;
        }
        this.$.electronApp.validationGatesPassed.push('A3.5 manifest-asset coherence');

        this.log.info('meteor build finished');

        if (this.mobilePlatform) {
            await this.removeMobilePlatform(this.mobilePlatform);
        }
    }

    changeDdpUrl() {
        if (this.$.env.options.ddpUrl !== null) {
            try {
                this.updateDdpUrl(this.$.env.paths.electronApp.meteorAppIndex);
            } catch (e) {
                this.log.error(`error while trying to change the ddp url: ${e.message}`);
                throw e;
            }
        }
    }

    /**
     * A2.6: Validates that the staged index.html ships with a deployable
     * ROOT_URL before packToAsar seals it into meteor.asar. Catches the
     * 'http://build/' placeholder Meteor emits when the inner 'meteor run'
     * was contended by a leftover meteor-desktop or rspack watcher and
     * acquireIndex() got back half-initialised HTML (seed e2e-4193).
     *
     * When --ddpUrl was supplied (--build-meteor path), additionally asserts
     * both ROOT_URL and DDP_DEFAULT_CONNECTION_URL exactly equal the
     * configured ddpUrl — updateDdpUrl@806-807 writes both, so a mismatch
     * means the rewrite was incomplete.
     *
     * When --ddpUrl is null (dev-mode npm run desktop path), DDP_DEFAULT_CONNECTION_URL
     * is allowed to be absent from the serialised __meteor_runtime_config__ —
     * Meteor omits it when no --server was passed to 'meteor run', and
     * skeleton/app.js:953-960 injects an override script at request time that
     * sets both keys to http://127.0.0.1:{meteorDevPort}/. The runtime layer
     * recovers the absence; the gate must not treat it as an error.
     *
     * Pairs with the downstream check in e2e/global-setup.js:212-243 that
     * reads packed asar bytes. Both layers coexist: A2.6 covers everything
     * through MeteorApp.build(); the e2e gate covers asars produced by older
     * meteor-desktop versions or out-of-band tooling.
     *
     * @throws {Error} if ROOT_URL is missing, if any present URL is
     *   unparseable / has hostname 'build', or (when --ddpUrl was supplied)
     *   if either URL is absent or does not match the configured ddpUrl.
     */
    validateRuntimeConfigUrls() {
        const indexPath = this.$.env.paths.electronApp.meteorAppIndex;
        let content;
        try {
            content = fs.readFileSync(indexPath, 'utf8');
        } catch (e) {
            throw new Error(`A2.6: cannot read index.html at ${indexPath}: ${e.message}`);
        }
        const matches = content.match(this.matcher);
        if (!matches) {
            throw new Error(`A2.6: __meteor_runtime_config__ not found in ${indexPath}`);
        }
        let runtimeConfig;
        try {
            runtimeConfig = JSON.parse(decodeURIComponent(matches[1]));
        } catch (e) {
            throw new Error(`A2.6: __meteor_runtime_config__ in ${indexPath} is not valid JSON: ${e.message}`);
        }
        const configuredDdpUrl = this.$.env.options.ddpUrl;
        let expectedUrl = null;
        if (configuredDdpUrl) {
            expectedUrl = configuredDdpUrl.substr(-1, 1) === '/' ? configuredDdpUrl : `${configuredDdpUrl}/`;
        }
        const fail = (reason, isBuildPlaceholder) => {
            const hint = isBuildPlaceholder
                ? '\nLikely cause: meteor-desktop\'s inner \'meteor run\' was contended by a leftover '
                  + 'meteor-desktop or rspack watcher from a prior incomplete build. Kill those '
                  + '(ps -axo pid,command | grep -E "meteor-desktop|rspack") and rebuild.'
                : '';
            throw new Error(
                `A2.6 runtime-config URL gate failed: ${reason}\n`
                + `  indexHtml:                  ${indexPath}\n`
                + `  ROOT_URL:                   ${runtimeConfig.ROOT_URL}\n`
                + `  DDP_DEFAULT_CONNECTION_URL: ${runtimeConfig.DDP_DEFAULT_CONNECTION_URL}\n`
                + `  configured --ddpUrl:        ${configuredDdpUrl || '(none)'}${
                    hint}`
            );
        };
        if (typeof runtimeConfig.ROOT_URL !== 'string' || !runtimeConfig.ROOT_URL) {
            fail('ROOT_URL is missing or empty', false);
        }
        ['ROOT_URL', 'DDP_DEFAULT_CONNECTION_URL'].forEach((key) => {
            const value = runtimeConfig[key];
            const isPresent = typeof value === 'string' && value.length > 0;
            if (!isPresent) {
                if (expectedUrl !== null) {
                    fail(`${key} is missing or empty (expected ${expectedUrl} via --ddpUrl)`, false);
                }
                return;
            }
            let url;
            try {
                url = new URL(value);
            } catch (e) {
                fail(`${key} is not a parseable URL: ${e.message}`, false);
            }
            if (url.hostname === 'build') {
                fail(`${key} hostname is 'build' (Meteor's "no --server provided" placeholder)`, true);
            }
            if (expectedUrl !== null && value !== expectedUrl) {
                fail(`${key}=${value} does not match configured --ddpUrl=${expectedUrl}`, false);
            }
        });
        this.log.info(`A2.6: runtime-config URLs OK (ROOT_URL=${runtimeConfig.ROOT_URL})`);
    }

    /**
     * Removes .map files and manifest source-map references from the staged
     * Meteor bundle on production builds before packToAsar seals meteor.asar.
     */
    stripSourceMaps() {
        if (!this.$.env.isProductionBuild()) {
            return;
        }

        const meteorAppDir = this.$.env.paths.electronApp.meteorApp;
        const resolvedBase = path.resolve(meteorAppDir);
        const resolveWithinMeteorApp = (relPath) => {
            const target = path.resolve(resolvedBase, relPath);
            const rel = path.relative(resolvedBase, target);
            if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
                return null;
            }
            return target;
        };

        let removedFiles = 0;
        let removedRefs = 0;
        const programJsonPath = this.$.env.paths.electronApp.meteorAppProgramJson;

        if (fs.existsSync(programJsonPath)) {
            const programJson = JSON.parse(fs.readFileSync(programJsonPath, 'utf8'));
            if (Array.isArray(programJson.manifest)) {
                const filteredManifest = [];
                programJson.manifest.forEach((entry) => {
                    const urlPath = typeof entry.url === 'string'
                        ? entry.url.split('?')[0]
                        : '';
                    const filePath = typeof entry.path === 'string' ? entry.path : '';
                    if (/\.map$/i.test(urlPath) || /\.map$/i.test(filePath)) {
                        if (filePath) {
                            const target = resolveWithinMeteorApp(filePath);
                            if (target && fs.existsSync(target)) {
                                fs.rmSync(target, { force: true });
                                removedFiles += 1;
                            }
                        }
                        removedRefs += 1;
                        return;
                    }

                    if (typeof entry.sourceMap === 'string' && entry.sourceMap.length > 0) {
                        const target = resolveWithinMeteorApp(entry.sourceMap);
                        if (target && fs.existsSync(target)) {
                            fs.rmSync(target, { force: true });
                            removedFiles += 1;
                        }
                    }

                    if ('sourceMap' in entry || 'sourceMapUrl' in entry) {
                        const cleaned = { ...entry };
                        delete cleaned.sourceMap;
                        delete cleaned.sourceMapUrl;
                        removedRefs += 1;
                        filteredManifest.push(cleaned);
                    } else {
                        filteredManifest.push(entry);
                    }
                });
                programJson.manifest = filteredManifest;
                fs.writeFileSync(programJsonPath, JSON.stringify(programJson, null, 4));
            }
        }

        const walkAndStrip = (dir) => {
            if (!fs.existsSync(dir)) {
                return;
            }
            fs.readdirSync(dir, { withFileTypes: true }).forEach((dirent) => {
                const full = path.join(dir, dirent.name);
                if (dirent.isDirectory()) {
                    walkAndStrip(full);
                } else if (/\.map$/i.test(dirent.name)) {
                    fs.rmSync(full, { force: true });
                    removedFiles += 1;
                }
            });
        };
        walkAndStrip(meteorAppDir);

        this.log.info(
            `stripped ${removedFiles} source map file(s) and ${removedRefs} manifest reference(s) from meteor bundle`
        );
    }

    packToAsar() {
        this.log.info('packing meteor app to asar archive');
        return new Promise((resolve, reject) => {
            asar.createPackage(
                this.$.env.paths.electronApp.meteorApp,
                path.join(this.$.env.paths.electronApp.root, 'meteor.asar')
            )
                .then(() => {
                    // On Windows some files might still be blocked. Giving a tick for them to be
                    // ready for deletion.
                    setImmediate(() => {
                        this.log.verbose('clearing meteor app after packing');
                        this.$.utils
                            .rmWithRetries('-rf', this.$.env.paths.electronApp.meteorApp)
                            .then(() => {
                                resolve();
                            })
                            .catch((e) => {
                                reject(e);
                            });
                    });
                });
        });
    }

    /**
     * A3: Validates the packed meteor.asar content.
     * Checks that index.html has the setImmediate polyfill and that JS files in packages/
     * have no unpatched 'var global = this' or 'import.meta' patterns left behind by injectEsm.
     */
    validateMeteorAsar() {
        const asarPath = path.join(this.$.env.paths.electronApp.root, 'meteor.asar');
        if (!fs.existsSync(asarPath)) {
            throw new Error('A3: meteor.asar not found — packToAsar() should have exited; build state is corrupt');
        }

        const allFiles = asar.listPackage(asarPath, { isPack: false });

        // Check index.html has setImmediate polyfill (confirms injectEsm ran)
        const indexFile = allFiles.find((f) => f === '/index.html' || f === 'index.html');
        if (!indexFile) {
            throw new Error('A3: meteor.asar — index.html not found in archive; packToAsar or copyBuild may have failed');
        } else {
            const indexHtml = asar.extractFile(asarPath, indexFile.replace(/^\//, '')).toString('utf-8');
            if (!indexHtml.includes('window.setImmediate')) {
                throw new Error('A3: meteor.asar index.html missing setImmediate polyfill — injectEsm did not run or was skipped');
            } else {
                this.log.info('A3: meteor.asar index.html has setImmediate polyfill — OK');
            }
            if (indexHtml.includes('type="module"') || indexHtml.includes("type='module'")) {
                throw new Error(
                    'A3: meteor.asar index.html has type=module scripts — '
                    + 'this breaks bare global assignments; injectEsm must not add type=module. '
                    + 'Check updateDdpUrl() and any other HTML post-processors.'
                );
            }
        }

        // Check JS files in packages/, dynamic/, and root-level for residual unpatched patterns
        const packageJsFiles = allFiles.filter((f) => f.startsWith('/packages/') && f.endsWith('.js'));
        const dynamicJsFiles = allFiles.filter((f) => f.startsWith('/dynamic/') && f.endsWith('.js'));
        const rootJsFiles = allFiles.filter(
            (f) => !f.startsWith('/packages/') && !f.startsWith('/app/')
                && !f.includes('/node_modules/') && !f.startsWith('/dynamic/')
                && f.endsWith('.js')
        );
        const residual = [];

        packageJsFiles.forEach((f) => {
            const content = asar.extractFile(asarPath, f.replace(/^\//, '')).toString('utf-8');
            if (hasResidualClientEsmPatterns(content, false)) {
                residual.push(f);
            }
        });

        dynamicJsFiles.forEach((f) => {
            const content = asar.extractFile(asarPath, f.replace(/^\//, '')).toString('utf-8');
            if (hasResidualClientEsmPatterns(content, false)) {
                residual.push(f);
            }
        });

        rootJsFiles.forEach((f) => {
            const content = asar.extractFile(asarPath, f.replace(/^\//, '')).toString('utf-8');
            if (hasResidualClientEsmPatterns(content, true)) {
                residual.push(f);
            }
        });

        if (residual.length > 0) {
            throw new Error(
                `A3: meteor.asar — ${residual.length} JS file(s) with unpatched ESM patterns:`
                + ` ${residual.join(', ')}`
            );
        } else {
            this.log.info(
                `A3: meteor.asar — ${packageJsFiles.length} packages/ + ${dynamicJsFiles.length} dynamic/`
                + ` + ${rootJsFiles.length} root JS file(s) checked,`
                + ' no unpatched global patterns'
            );
        }

        if (this.$.env.isProductionBuild()) {
            const mapFiles = allFiles.filter((f) => /\.map$/i.test(f));
            if (mapFiles.length > 0) {
                throw new Error(
                    `A3: meteor.asar — production bundle contains ${mapFiles.length} source map file(s):`
                    + ` ${mapFiles.join(', ')}`
                );
            }

            const programJsonFile = allFiles.find((f) => f === '/program.json' || f === 'program.json');
            if (programJsonFile) {
                const programJson = JSON.parse(
                    asar.extractFile(asarPath, programJsonFile.replace(/^\//, '')).toString('utf-8')
                );
                const mapRefs = (programJson.manifest || []).filter((entry) => {
                    const urlPath = typeof entry.url === 'string' ? entry.url.split('?')[0] : '';
                    const filePath = typeof entry.path === 'string' ? entry.path : '';
                    return Boolean(
                        entry.sourceMap
                        || entry.sourceMapUrl
                        || /\.map$/i.test(urlPath)
                        || /\.map$/i.test(filePath)
                    );
                });
                if (mapRefs.length > 0) {
                    throw new Error(
                        `A3: meteor.asar — production program.json contains ${mapRefs.length}`
                        + ' source map reference(s)'
                    );
                }
            }
        }
    }

    /**
     * A3.5: Validates manifest-asset coherence in the packed meteor.asar.
     * Ensures every asset referenced in index.html is resolvable via program.json
     * manifest (not just present on disk), preventing runtime AssetHandler misses
     * that cause IndexHandler to serve HTML instead of JS/CSS.
     *
     * @throws {Error} if any coherence check fails (build-blocking)
     */
    validateManifestAssetCoherence() {
        const asarPath = path.join(this.$.env.paths.electronApp.root, 'meteor.asar');
        if (!fs.existsSync(asarPath)) {
            throw new Error('A3.5: meteor.asar not found — cannot validate manifest coherence');
        }

        const allFiles = asar.listPackage(asarPath, { isPack: false });
        const allFilesSet = new Set(allFiles.map((f) => f.replace(/^\//, '')));

        const indexHtml = asar.extractFile(asarPath, 'index.html').toString('utf-8');

        let programJson;
        try {
            programJson = JSON.parse(
                asar.extractFile(asarPath, 'program.json').toString('utf-8')
            );
        } catch (e) {
            throw new Error(`A3.5: could not parse program.json from meteor.asar: ${e.message}`);
        }

        // Build URL lookup map from manifest entries (where === 'client').
        // Keys are URL paths stripped of query string and leading slash.
        const manifestByUrl = new Map();
        (programJson.manifest || [])
            .filter((entry) => entry.where === 'client')
            .forEach((entry) => {
                if (entry.url) {
                    const urlKey = entry.url.split('?')[0].replace(/^\//, '');
                    manifestByUrl.set(urlKey, entry);
                }
            });

        // Assets served dynamically by WwwHandler, not via AssetHandler manifest lookup.
        const DYNAMIC_ASSETS = new Set(['cordova.js', 'desktop-hcp.js']);

        // ── Check 1: Manifest Coverage ──────────────────────────────────
        // Every <script src> and <link href> in index.html must be resolvable
        // via the program.json manifest, since the runtime AssetHandler uses
        // the manifest to look up assets. If an asset is missing from the
        // manifest, AssetHandler returns null and IndexHandler serves HTML.

        const scriptSrcs = [...indexHtml.matchAll(/<script[^>]+src="([^"]+)"/g)]
            .map((m) => m[1]);
        // Only check <link rel="stylesheet"> tags — favicons, icons, and other
        // non-stylesheet <link> tags are static assets that do not need manifest
        // entries for the runtime AssetHandler to function.
        const linkHrefs = [...indexHtml.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)]
            .map((m) => m[1])
            .concat(
                [...indexHtml.matchAll(/<link[^>]+href="([^"]+)"[^>]+rel="stylesheet"/g)]
                    .map((m) => m[1])
            );

        const unmanifestedRefs = [];
        const matchedManifestEntries = [];

        [...scriptSrcs, ...linkHrefs].forEach((ref) => {
            const refPath = ref.split('?')[0].replace(/^\//, '');

            if (DYNAMIC_ASSETS.has(refPath)) {
                return;
            }
            // Skip external URLs
            if (refPath.startsWith('http') || refPath.startsWith('//')) {
                return;
            }

            // In skipMobileBuild (dev) mode, /build-chunks-*/* and /__rspack__/* references
            // are served at runtime by the rspack dev server via the AssetHandler proxy
            // (skeleton/app.js:770-779). They have no program.json manifest entry by design;
            // the runtime proxy bypasses AssetHandler's manifest lookup. Same dev-mode
            // tolerance as A2.5 (~line 1138) and injectEsm's link validator (~line 2001).
            if (this.$.env.options.skipMobileBuild
                && (RSPACK_CHUNK_PATH_RE.test(refPath) || refPath.startsWith('__rspack__/'))) {
                this.log.info(`A3.5: allowing dev-mode runtime-resolved ref: /${refPath}`);
                return;
            }

            if (manifestByUrl.has(refPath)) {
                matchedManifestEntries.push(manifestByUrl.get(refPath));
            } else {
                unmanifestedRefs.push(`/${refPath}`);
            }
        });

        if (unmanifestedRefs.length > 0) {
            throw new Error(
                `A3.5: index.html references ${unmanifestedRefs.length} asset(s)`
                + ` not in program.json manifest (runtime AssetHandler will fail):\n${
                    unmanifestedRefs.join('\n')}`
            );
        }
        this.log.info(
            `A3.5: all ${matchedManifestEntries.length} index.html`
            + ' script/link references found in program.json manifest — OK'
        );

        // ── Check 2: Manifest Path Existence ────────────────────────────
        // Every matched manifest entry's path field must resolve to a real
        // file inside the asar.

        const missingPaths = [];
        matchedManifestEntries.forEach((entry) => {
            if (entry.path && !allFilesSet.has(entry.path)) {
                missingPaths.push(entry.path);
            }
        });

        if (missingPaths.length > 0) {
            throw new Error(
                `A3.5: ${missingPaths.length} manifest entry path(s)`
                + ` missing from meteor.asar:\n${
                    missingPaths.join('\n')}`
            );
        }
        this.log.info(
            `A3.5: all ${matchedManifestEntries.length} matched manifest`
            + ' entry paths exist in meteor.asar — OK'
        );

        // ── Check 3: Rspack Dev Placeholder Detection ───────────────────
        // If __rspack__/client-rspack.js exists, verify it is a real prod
        // bundle and not the dev HMR placeholder (945 bytes of comments).
        // In skipMobileBuild (dev) mode the placeholder is expected — the real
        // bundle is served at runtime by the rspack dev server via HMR.

        const rspackFile = '__rspack__/client-rspack.js';
        if (allFilesSet.has(rspackFile)) {
            const rspackContent = asar.extractFile(asarPath, rspackFile)
                .toString('utf-8');
            const isPlaceholder = rspackContent
                .includes('No code generated as served by HMR server');
            const tooSmall = rspackContent.length < 10240;

            if (isPlaceholder || tooSmall) {
                if (this.$.env.options.skipMobileBuild) {
                    this.log.warn(
                        'A3.5: __rspack__/client-rspack.js is a dev HMR placeholder'
                        + ` (${rspackContent.length} bytes) — expected in dev mode,`
                        + ' real bundle served by rspack dev server at runtime'
                    );
                } else {
                    const rspackCtx = this.$.env.paths.meteorApp.rspack;
                    throw new Error(
                        'A3.5: __rspack__/client-rspack.js is a dev HMR'
                        + ` placeholder (${rspackContent.length} bytes)`
                        + ` — stale ${rspackCtx.buildContext}/main-dev/ was used`
                        + ' instead of main-prod/'
                    );
                }
            } else {
                this.log.info(
                    `A3.5: rspack client bundle is ${rspackContent.length}`
                    + ' bytes (not a dev placeholder) — OK'
                );
            }
        }

        // ── Check 4: CSS Content-Type Validation ────────────────────────
        // For each <link href> pointing to a build-chunks*/ path (v1.x defaults
        // OR @meteorjs/rspack@^2.x METEOR_LOCAL_DIR-derived suffixes), verify
        // the file contains CSS and not HTML or JS served under a .css extension.
        // In skipMobileBuild (dev) mode, build-chunks*/*.css that contains HTML
        // is expected — it's Meteor's SPA fallback for a path that the rspack
        // dev server (not the Meteor server) serves at runtime. Same pattern as
        // the __rspack__/client-rspack.js placeholder tolerance above. Demote
        // to a warning in dev; remain strict in PROD.

        const cssErrors = [];
        linkHrefs.forEach((href) => {
            const hrefPath = href.split('?')[0].replace(/^\//, '');
            // Chunks-only (not assets) and CSS-only — match v1.x 'build-chunks/'
            // AND any v2.x 'build-chunks-<suffix>/'. Asset shapes are excluded
            // by re-asserting the 'build-chunks' literal prefix.
            if (!hrefPath.startsWith('build-chunks')
                || !RSPACK_CHUNK_PATH_RE.test(hrefPath)
                || !hrefPath.endsWith('.css')) {
                return;
            }
            // Resolve through the manifest so app/-bundled CSS is also validated:
            // the runtime AssetHandler reads the asar at entry.path, so that is
            // the file whose content this check must inspect.
            const manifestEntry = manifestByUrl.get(hrefPath);
            const asarFile = manifestEntry && manifestEntry.path
                ? manifestEntry.path
                : hrefPath;
            if (!allFilesSet.has(asarFile)) {
                return; // Already caught by Check 2
            }
            const content = asar.extractFile(asarPath, asarFile)
                .toString('utf-8').trimStart().substring(0, 1024);
            if (content.includes('<!DOCTYPE') || content.includes('<html')) {
                cssErrors.push(`/${hrefPath}`);
            }
        });

        if (cssErrors.length > 0) {
            if (this.$.env.options.skipMobileBuild) {
                this.log.warn(
                    'A3.5: build-chunks CSS file(s) contain HTML — expected in dev mode,'
                    + ` real CSS served by rspack dev server at runtime:\n${
                        cssErrors.join('\n')}`
                );
            } else {
                throw new Error(
                    'A3.5: build-chunks CSS file(s) contain non-CSS'
                    + ` content:\n${cssErrors.join('\n')}`
                );
            }
        } else {
            this.log.info('A3.5: CSS content validation passed — OK');
        }
    }

    /**
     * Wrapper for spawning npm.
     * @param {Array}  commands - commands for spawn
     * @param {string} stdio
     * @param {string} cwd
     * @return {Promise}
     */
    runNpm(commands, stdio = 'ignore', cwd = this.$.env.paths.meteorApp.root) {
        return new Promise((resolve, reject) => {
            this.log.verbose(`executing meteor npm ${commands.join(' ')}`);

            spawn('meteor', ['npm', ...commands], {
                cwd,
                stdio,
                env: sanitizeInstallEnv(process.env)
            }).on('exit', (code) => (
                (code === 0) ? resolve() : reject(new Error(`npm exit code was ${code}`))
            ));
        });
    }
}
