import * as asar from '@electron/asar';
import { LocalInstaller, progress } from 'install-local';
import { transformFileSync } from '@babel/core';
import presetEnv from '@babel/preset-env';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import semver from 'semver';
import * as uglify from 'terser';

import Log from './log.js';
import { sanitizeInstallEnv } from './electronBuilder.js';
import ElectronAppScaffold from './electronAppScaffold.js';
import DependenciesManager from './dependenciesManager.js';
import BinaryModuleDetector from './binaryModulesDetector.js';

/**
 * Represents the .desktop dir scaffold.
 * @class
 */
export default class ElectronApp {
    /**
     * @param {MeteorDesktop} $ - context
     * @constructor
     */
    constructor($) {
        this.log = new Log('electronApp');
        this.scaffold = new ElectronAppScaffold($);
        this.depsManager = new DependenciesManager(
            $,
            this.scaffold.getDefaultPackageJson().dependencies
        );
        this.$ = $;
        this.meteorApp = this.$.meteorApp;
        this.packageJson = null;
        this.version = null;
        this.compatibilityVersion = null;
        this.deprectatedPlugins = ['meteor-desktop-localstorage'];
        this.validationGatesPassed = [];
    }

    /**
     * Makes an app.asar from the skeleton app.
     * @property {Array} excludeFromDel - list of paths to exclude from deleting
     * @returns {Promise}
     */
    packSkeletonToAsar(excludeFromDel = []) {
        this.log.info('packing skeleton app and node_modules to asar archive');
        return new Promise((resolve, reject) => {
            const extract = this.getModulesToExtract();
            const appNodeModules = path.join(this.$.env.paths.electronApp.appRoot, 'node_modules');
            let movedNodeModules = false;
            let extracted = false;

            const restoreNodeModules = () => {
                if (movedNodeModules && fs.existsSync(appNodeModules)
                    && !fs.existsSync(this.$.env.paths.electronApp.nodeModules)) {
                    this.log.debug('moving node_modules back from app dir');
                    fs.renameSync(appNodeModules, this.$.env.paths.electronApp.nodeModules);
                    movedNodeModules = false;
                }

                if (extracted) {
                    // We need to create a full node modules back. In other words we want
                    // the extracted modules back.
                    extract.forEach((module) => fs.cpSync(
                        path.join(this.$.env.paths.electronApp.extractedNodeModules, module),
                        path.join(this.$.env.paths.electronApp.nodeModules, module),
                        { recursive: true }
                    ));

                    // Get the .bin back.
                    if (this.$.utils.exists(
                        this.$.env.paths.electronApp.extractedNodeModulesBin
                    )) {
                        const binSrc = this.$.env.paths.electronApp.extractedNodeModulesBin;
                        const binDest = path.join(this.$.env.paths.electronApp.nodeModules, '.bin');
                        fs.readdirSync(binSrc).forEach((item) => {
                            fs.cpSync(path.join(binSrc, item), path.join(binDest, item));
                        });
                    }
                    extracted = false;
                }
            };

            try {
                // We want to pack skeleton app and node_modules together, so we need to temporarily
                // move node_modules to app dir.
                this.log.debug('moving node_modules to app dir');

                fs.renameSync(this.$.env.paths.electronApp.nodeModules, appNodeModules);
                movedNodeModules = true;

                extracted = this.extractModules(extract);

                const asarOptions = this.$.env.isProductionBuild()
                    ? {
                        globOptions: {
                            ignore: {
                                ignored: (p) => /\.map$/i.test(p.name)
                            }
                        }
                    }
                    : {};

                this.log.debug('packing');
                asar.createPackageWithOptions(
                    this.$.env.paths.electronApp.appRoot,
                    this.$.env.paths.electronApp.appAsar,
                    asarOptions
                )
                    .then(() => {
                        restoreNodeModules();

                        this.log.debug('deleting source files');
                        const exclude = [this.$.env.paths.electronApp.nodeModules].concat(
                            [
                                this.$.env.paths.electronApp.appAsar,
                                this.$.env.paths.electronApp.packageJson
                            ],
                            excludeFromDel
                        );

                        fs.readdirSync(this.$.env.paths.electronApp.root).forEach((entry) => {
                            const full = path.join(this.$.env.paths.electronApp.root, entry);
                            if (!exclude.includes(full)) {
                                fs.rmSync(full, {
                                    recursive: true, force: true, maxRetries: 3, retryDelay: 150
                                });
                            }
                        });
                        resolve();
                    })
                    .catch((err) => {
                        restoreNodeModules();
                        reject(err);
                    });
            } catch (err) {
                restoreNodeModules();
                reject(err);
            }
        });
    }

    /**
     * Moves specified node modules to a separate directory.
     * @param {Array} extract
     * @returns {boolean}
     */
    extractModules(extract) {
        const ext = ['.js', '.bat', '.sh', '.cmd', ''];

        if (extract.length > 0) {
            if (this.$.utils.exists(this.$.env.paths.electronApp.extractedNodeModules)) {
                fs.rmSync(this.$.env.paths.electronApp.extractedNodeModules, {
                    recursive: true, force: true, maxRetries: 3, retryDelay: 150
                });
            }
            fs.mkdirSync(this.$.env.paths.electronApp.extractedNodeModules);
            fs.mkdirSync(this.$.env.paths.electronApp.extractedNodeModulesBin);

            extract.forEach((module) => {
                fs.renameSync(
                    path.join(this.$.env.paths.electronApp.appRoot, 'node_modules', module),
                    path.join(this.$.env.paths.electronApp.extractedNodeModules, module),
                );
                // Move bins.
                this.extractBin(module, ext);
            });

            return true;
        }
        return false;
    }

    /**
     * Extracts the bin files associated with a certain node modules.
     *
     * @param module
     * @param ext
     */
    extractBin(module, ext) {
        let packageJson;
        try {
            packageJson = JSON.parse(
                fs.readFileSync(
                    path.join(
                        this.$.env.paths.electronApp.extractedNodeModules, module, 'package.json'
                    ),
                    'utf8'
                )
            );
        } catch {
            packageJson = {};
        }

        const bins = ('bin' in packageJson && typeof packageJson.bin === 'object') ? Object.keys(packageJson.bin) : [];

        if (bins.length > 0) {
            bins.forEach((bin) => {
                ext.forEach((extension) => {
                    const binFilePath = path.join(
                        this.$.env.paths.electronApp.appRoot,
                        'node_modules',
                        '.bin',
                        `${bin}${extension}`
                    );
                    if (this.$.utils.exists(binFilePath)
                        || this.$.utils.symlinkExists(binFilePath)
                    ) {
                        fs.renameSync(
                            binFilePath,
                            path.join(
                                this.$.env.paths.electronApp.extractedNodeModulesBin,
                                `${bin}${extension}`
                            )
                        );
                    }
                });
            });
        }
    }

    /**
     * Merges the `extract` field with automatically detected modules.
     */
    getModulesToExtract() {
        const binaryModulesDetector = new BinaryModuleDetector(this.$.env.paths.electronApp.nodeModules);
        const toBeExtracted = binaryModulesDetector.detect();

        let { extract } = this.$.desktop.getSettings();

        if (!Array.isArray(extract)) {
            extract = [];
        }

        const merge = {};
        toBeExtracted.concat(extract).forEach((module) => {
            merge[module] = true;
        });
        extract = Object.keys(merge);
        if (extract.length > 0) {
            this.log.verbose(`resultant modules to extract list is: ${extract.join(', ')}`);
        }
        return extract;
    }

    /**
     * Calculates a md5 from all dependencies.
     */
    calculateCompatibilityVersion() {
        this.log.verbose('calculating compatibility version');
        const settings = this.$.desktop.getSettings();

        const md5 = crypto.createHash('md5');
        let dependencies = this.depsManager.getDependencies();
        const dependenciesSorted = Object.keys(dependencies).sort();
        dependencies = dependenciesSorted.map((dependency) => `${dependency}:${dependencies[dependency]}`);
        const mainCompatibilityVersion = this.$.getVersion().split('.');
        this.log.debug('meteor-desktop compatibility version is ',
            `${mainCompatibilityVersion[0]}`);
        dependencies.push(
            `meteor-desktop:${mainCompatibilityVersion[0]}`
        );

        const desktopCompatibilityVersion = settings.version.split('.')[0];
        this.log.debug('.desktop compatibility version is ', desktopCompatibilityVersion);
        dependencies.push(
            `desktop-app:${desktopCompatibilityVersion}`
        );

        if (process.env.METEOR_DESKTOP_DEBUG_DESKTOP_COMPATIBILITY_VERSION
            || process.env.METEOR_DESKTOP_DEBUG
        ) {
            this.log.debug(`compatibility version calculated from ${JSON.stringify(dependencies)}`);
        }

        md5.update(JSON.stringify(dependencies));

        this.compatibilityVersion = md5.digest('hex');
    }

    async init() {
        try {
            await this.$.electron.init();
            await this.$.electronBuilder.init();
        } catch (e) {
            this.log.warn('error occurred while initialising electron and electron-builder integration', e);
            process.exit(1);
        }
    }

    /**
     * Runs all necessary tasks to build the desktopified app.
     */
    async build(run = false) {
        // TODO: refactor to a task runner
        this.log.info('scaffolding');

        if (!this.$.desktop.check()) {
            if (!this.$.env.options.scaffold) {
                this.log.error('seems that you do not have a .desktop dir in your project or it is'
                    + ' corrupted. Run \'npm run desktop -- init\' to get a new one.');
                // A refusal is a failure, and a script driving this has to be able to see it.
                // The old exit(0) avoided npm printing its own error block on top; measured on
                // npm 12.0.2, a failing script prints two `npm notice` lines and no error block.
                process.exit(1);
            } else {
                this.$.desktop.scaffold();
                this.$.meteorApp.updateGitIgnore();
            }
        }

        await this.init();

        try {
            this.$.meteorApp.updateGitIgnore();
        } catch (e) {
            this.log.warn(`error occurred while adding ${this.$.env.paths.electronApp.rootName}`
                + 'to .gitignore: ', e);
        }

        try {
            await this.$.meteorApp.removeDeprecatedPackages();
        } catch (e) {
            this.log.error('error while removing deprecated packages: ', e);
            process.exit(1);
        }

        try {
            await this.scaffold.make();
        } catch (e) {
            this.log.error('error while scaffolding: ', e);
            process.exit(1);
        }

        try {
            const fileName = '.npmrc';
            const dirName = '.meteor/desktop-build';
            if (fs.existsSync(dirName) && fs.existsSync(fileName)) {
                fs.copyFileSync(fileName, `${dirName}/${fileName}`);
            }
        } catch (e) {
            this.log.warn('error while copying .npmrc', e);
        }

        try {
            await this.exposeElectronModules();
        } catch (e) {
            this.log.error('error while exposing electron modules: ', e);
            process.exit(1);
        }

        try {
            this.updatePackageJsonFields();
        } catch (e) {
            this.log.error('error while updating package.json: ', e);
            throw e;
        }

        try {
            this.updateDependenciesList();
        } catch (e) {
            this.log.error('error while merging dependencies list: ', e);
            throw e;
        }

        try {
            this.calculateCompatibilityVersion();
        } catch (e) {
            this.log.error('error while calculating compatibility version: ', e);
            process.exit(1);
        }

        try {
            await this.handleTemporaryNodeModules();
        } catch (e) {
            this.log.error('error occurred while handling temporary node_modules: ', e);
            process.exit(1);
        }

        let nodeModulesRemoved;
        try {
            nodeModulesRemoved = await this.handleStateOfNodeModules();
        } catch (e) {
            this.log.error('error occurred while clearing node_modules: ', e);
            process.exit(1);
        }

        try {
            await this.rebuildDeps(true);
        } catch (e) {
            this.log.error('error occurred while installing node_modules: ', e);
            process.exit(1);
        }

        if (!nodeModulesRemoved) {
            try {
                await this.rebuildDeps();
            } catch (e) {
                this.log.error('error occurred while rebuilding native node modules: ', e);
                process.exit(1);
            }
        }

        try {
            await this.linkNpmPackages();
        } catch (e) {
            this.log.error(`linking packages failed: ${e}`);
            process.exit(1);
        }

        try {
            await this.installLocalNodeModules();
        } catch (e) {
            this.log.error('error occurred while installing local node modules: ', e);
            process.exit(1);
        }

        try {
            await this.ensureMeteorDependencies();
        } catch (e) {
            this.log.error('error occurred while ensuring meteor dependencies are installed: ', e);
            process.exit(1);
        }

        // TODO: find a way to avoid copying .desktop to a temp location
        try {
            this.copyDesktopToDesktopTemp();
        } catch (e) {
            this.log.error('error while copying .desktop to a temporary location: ', e);
            process.exit(1);
        }

        try {
            await this.updateSettingsJsonFields();
        } catch (e) {
            this.log.error('error while updating settings.json: ', e);
            process.exit(1);
        }

        try {
            await this.excludeFilesFromArchive();
        } catch (e) {
            this.log.error('error while excluding files from packing to asar: ', e);
            process.exit(1);
        }

        // Transpile before packing so skeleton app files are transpiled into app.asar.
        // packSkeletonToAsar deletes the app/ dir after packing; running transpileAndMinify
        // first ensures appRoot is still present when readDir is called.
        try {
            await this.transpileAndMinify();
        } catch (e) {
            this.log.error('error while transpiling or minifying: ', e);
            process.exit(1);
        }

        if (this.$.env.isProductionBuild()) {
            try {
                await this.packSkeletonToAsar([
                    this.$.env.paths.desktopTmp.root,
                    this.$.env.paths.electronApp.extracted
                ]);
            } catch (e) {
                this.log.error('error while packing skeleton to asar: ', e);
                process.exit(1);
            }
        }

        // Discover expected files from desktopTmp before packing deletes it.
        let discoveredDesktopFiles = [];
        try {
            discoveredDesktopFiles = this.discoverDesktopAsarFiles();
            this.log.verbose(`discovered ${discoveredDesktopFiles.length} files in .desktop for asar validation`);
        } catch (e) {
            this.log.warn('could not discover desktop files for asar validation: ', e);
        }

        // Flush non-JS files to disk before packing. Files copied via fs.cpSync may
        // still be buffered by the OS when @electron/asar reads them, producing null bytes.
        try {
            this.flushDesktopTmpFiles();
        } catch (e) {
            this.log.warn('could not flush desktop tmp files before packing: ', e);
        }

        try {
            await this.packDesktopToAsar();
        } catch (e) {
            this.log.error('error occurred while packing .desktop to asar: ', e);
            process.exit(1);
        }

        try {
            this.validateDesktopAsar(discoveredDesktopFiles);
        } catch (e) {
            this.log.error('desktop.asar validation failed: ', e);
            process.exit(1);
        }

        try {
            await this.getMeteorClientBuild();
        } catch (e) {
            this.log.error('error occurred during getting meteor mobile build: ', e);
            process.exit(1);
        }

        // A7: Build summary gate — log which validation gates passed.
        if (this.validationGatesPassed.length > 0) {
            this.log.info(`A7 build summary: gates passed: ${this.validationGatesPassed.join(', ')}`);
        } else {
            this.log.warn('A7 build summary: no validation gates were recorded');
        }

        if (run) {
            this.log.info('running');
            this.$.electron.run();
        } else {
            this.log.info('built');
        }
    }

    /**
     * Copies the `exposedModules` setting from `settings.json` into `preload.js` modifying its code
     * so that the script will have it hardcoded.
     */
    exposeElectronModules() {
        const { exposedModules } = this.$.desktop.getSettings();
        if (exposedModules && Array.isArray(exposedModules) && exposedModules.length > 0) {
            let preload = fs.readFileSync(this.$.env.paths.electronApp.preload, 'utf8');
            const modules = this.$.desktop.getSettings()
                .exposedModules
                .reduce(
                    // eslint-disable-next-line no-return-assign,no-param-reassign
                    (prev, module) => (prev += `'${module}', `, prev), ''
                );

            preload = preload.replace('const exposedModules = [', `const exposedModules = [${modules}`);
            fs.writeFileSync(this.$.env.paths.electronApp.preload, preload);
        }
    }

    /**
     * Ensures all required dependencies are added to the Meteor project.
     * @returns {Promise.<void>}
     */
    async ensureMeteorDependencies() {
        let packages = [];
        const packagesWithVersion = [];
        let plugins = 'plugins [';

        Object.keys(this.$.desktop.getDependencies().plugins).forEach((plugin) => {
            // Read package.json of the plugin.
            const packageJson = JSON.parse(
                fs.readFileSync(
                    path.join(
                        this.$.env.paths.electronApp.nodeModules, plugin, 'package.json'
                    ),
                    'utf8'
                )
            );

            if ('meteorDependencies' in packageJson && typeof packageJson.meteorDependencies === 'object') {
                plugins += `${plugin}, `;
                packages.unshift(...Object.keys(packageJson.meteorDependencies));
                packagesWithVersion.unshift(...packages.map((packageName) => {
                    if (packageJson.meteorDependencies[packageName] === '@version') {
                        return `${packageName}@${packageJson.version}`;
                    }
                    return `${packageName}@${packageJson.meteorDependencies[packageName]}`;
                }));
            }
        });

        const packagesCount = packages.length;
        packages = packages.filter((value) => !this.deprectatedPlugins.includes(value));
        if (packagesCount !== packages.length) {
            this.log.warn('you have some deprecated meteor desktop plugins in your settings, please remove '
                + `them (deprecated plugins: ${this.deprectatedPlugins.join(', ')})`);
        }

        if (packages.length > 0) {
            plugins = `${plugins.substr(0, plugins.length - 2)}]`;
            try {
                await this.$.meteorApp.meteorManager.ensurePackages(
                    packages, packagesWithVersion, plugins
                );
            } catch (e) {
                throw new Error(e);
            }
        }
    }

    /**
     * Builds meteor app.
     */
    async getMeteorClientBuild() {
        await this.$.meteorApp.build();
    }

    /**
     * Removes node_modules if needed.
     * @returns {Promise<boolean>}
     */
    async handleStateOfNodeModules() {
        if (this.$.env.isProductionBuild() || this.$.env.options.ia32) {
            if (!this.$.env.isProductionBuild()) {
                this.log.info('clearing node_modules because we need to have it clear for ia32 rebuild');
            } else {
                this.log.info('clearing node_modules because this is a production build');
            }
            try {
                await this.$.utils.rmWithRetries(
                    '-rf', this.$.env.paths.electronApp.nodeModules
                );
            } catch (e) {
                throw new Error(e);
            }
            return true;
        }
        return false;
    }

    /**
     * If there is a temporary node_modules folder and no node_modules folder, we will
     * restore it, as it might be a leftover from an interrupted flow.
     * @returns {Promise<void>}
     */
    async handleTemporaryNodeModules() {
        if (this.$.utils.exists(this.$.env.paths.electronApp.tmpNodeModules)) {
            if (!this.$.utils.exists(this.$.env.paths.electronApp.nodeModules)) {
                this.log.debug('moving temp node_modules back');
                fs.renameSync(
                    this.$.env.paths.electronApp.tmpNodeModules,
                    this.$.env.paths.electronApp.nodeModules
                );
            } else {
                // If there is a node_modules folder, we should clear the temporary one.
                this.log.debug('clearing temp node_modules because new one is already created');
                try {
                    await this.$.utils.rmWithRetries(
                        '-rf', this.$.env.paths.electronApp.tmpNodeModules
                    );
                } catch (e) {
                    throw new Error(e);
                }
            }
        }
    }

    /**
     * Runs npm link for every package specified in settings.json->linkPackages.
     */
    async linkNpmPackages() {
        if (this.$.env.isProductionBuild()) {
            return;
        }
        const settings = this.$.desktop.getSettings();
        const promises = [];
        if ('linkPackages' in this.$.desktop.getSettings()) {
            if (Array.isArray(settings.linkPackages)) {
                settings.linkPackages.forEach((packageName) => promises.push(
                    this.$.meteorApp.runNpm(
                        ['link', packageName],
                        undefined,
                        this.$.env.paths.electronApp.root
                    )
                ));
            }
        }
        await Promise.all(promises);
    }

    /**
     * Warns if plugins version are outdated in compare to the newest scaffold.
     * @param {Object} pluginsVersions - current plugins versions from settings.json
     */
    checkPluginsVersion(pluginsVersions) {
        const settingsJson = JSON.parse(
            fs.readFileSync(path.join(this.$.env.paths.scaffold, 'settings.json'), 'utf-8')
        );
        const scaffoldPluginsVersion = this.$.desktop.getDependencies(settingsJson, false).plugins;
        Object.keys(pluginsVersions).forEach((pluginName) => {
            if (pluginName in scaffoldPluginsVersion
                && scaffoldPluginsVersion[pluginName] !== pluginsVersions[pluginName]
                && semver.lt(pluginsVersions[pluginName], scaffoldPluginsVersion[pluginName])
            ) {
                this.log.warn(`you are using outdated version ${pluginsVersions[pluginName]} of `
                    + `${pluginName}, the suggested version to use is `
                    + `${scaffoldPluginsVersion[pluginName]}`);
            }
        });
    }

    /**
     * Merges core dependency list with the dependencies from .desktop.
     */
    updateDependenciesList() {
        this.log.info('updating list of package.json\'s dependencies');
        const desktopDependencies = this.$.desktop.getDependencies();

        this.checkPluginsVersion(desktopDependencies.plugins);

        this.log.debug('merging settings.json[dependencies]');
        this.depsManager.mergeDependencies(
            'settings.json[dependencies]',
            desktopDependencies.fromSettings
        );
        this.log.debug('merging settings.json[plugins]');
        this.depsManager.mergeDependencies(
            'settings.json[plugins]',
            desktopDependencies.plugins
        );

        this.log.debug('merging dependencies from modules');
        Object.keys(desktopDependencies.modules).forEach((module) => this.depsManager.mergeDependencies(
            `module[${module}]`,
            desktopDependencies.modules[module]
        ));

        this.packageJson.dependencies = this.depsManager.getRemoteDependencies();
        this.packageJson.localDependencies = this.depsManager.getLocalDependencies();

        this.log.debug('writing updated package.json');
        fs.writeFileSync(
            this.$.env.paths.electronApp.packageJson, JSON.stringify(this.packageJson, null, 2)
        );
    }

    /**
     * Install node modules from local paths using local-install.
     *
     * @param {string} arch
     * @returns {Promise}
     */
    installLocalNodeModules(arch = this.$.env.options.ia32 || process.arch === 'ia32' ? 'ia32' : 'x64') {
        const localDependencies = Object.values(this.packageJson.localDependencies);
        if (localDependencies.length === 0) {
            return Promise.resolve();
        }
        this.log.info('installing local node modules');
        const lastRebuild = this.$.electronBuilder.prepareLastRebuildObject(arch);
        const env = sanitizeInstallEnv(this.$.electronBuilder.getGypEnv(lastRebuild.frameworkInfo, lastRebuild.platform, lastRebuild.arch));
        const installer = new LocalInstaller(
            { [this.$.env.paths.electronApp.root]: localDependencies },
            { npmEnv: env }
        );
        progress(installer);
        return installer.install();
    }

    /**
     * Rebuild binary dependencies against Electron's node headers.
     * @returns {Promise}
     */
    rebuildDeps(install = false) {
        if (install) {
            this.log.info('issuing node_modules install from electron-builder');
        } else {
            this.log.info('issuing native modules rebuild from electron-builder');
        }

        const arch = this.$.env.options.ia32 || process.arch === 'ia32' ? 'ia32' : 'x64';

        if (this.$.env.options.ia32) {
            this.log.verbose('forcing rebuild for 32bit');
        } else {
            this.log.verbose(`rebuilding for ${arch}`);
        }

        return this.$.electronBuilder.installOrRebuild(arch, undefined, install);
    }

    /**
     * Update package.json fields accordingly to what is set in settings.json.
     *
     * packageJson.name = settings.projectName
     * packageJson.version = settings.version
     * packageJson.* = settings.packageJsonFields
     */
    updatePackageJsonFields() {
        this.log.verbose('updating package.json fields');
        const settings = this.$.desktop.getSettings();
        /** @type {desktopSettings} */
        const packageJson = this.scaffold.getDefaultPackageJson();

        packageJson.version = settings.version;
        if ('packageJsonFields' in settings) {
            Object.assign(packageJson, settings.packageJsonFields);
        }
        Object.assign(packageJson, { name: settings.projectName });

        this.log.debug('writing updated package.json');
        fs.writeFileSync(
            this.$.env.paths.electronApp.packageJson, JSON.stringify(packageJson, null, 4)
        );
        this.packageJson = packageJson;
    }

    /**
     * Updates settings.json with env (prod/dev) information and versions.
     */
    async updateSettingsJsonFields() {
        this.log.debug('updating settings.json fields');
        const settings = this.$.desktop.getSettings();

        // Save versions.
        settings.compatibilityVersion = this.compatibilityVersion;

        // Pass information about build type to the settings.json.
        settings.env = (this.$.env.isProductionBuild())
            ? 'prod' : 'dev';

        const version = await this.$.desktop.getHashVersion();
        settings.desktopVersion = `${version}_${settings.env}`;

        settings.meteorDesktopVersion = this.$.getVersion();

        if (this.$.env.options.prodDebug) {
            settings.prodDebug = true;
        }

        // In dev mode, pass the Meteor dev server port so the skeleton can proxy
        // JS file requests directly to the running Meteor server (which holds
        // individual package files in memory that don't exist on disk).
        if (settings.env !== 'prod') {
            settings.meteorDevServerPort = this.$.env.options.port || 3080;
        }

        fs.writeFileSync(
            this.$.env.paths.desktopTmp.settings, JSON.stringify(settings, null, 4)
        );
    }

    /**
     * Copies files from prepared .desktop to desktop.asar in electron app.
     */
    packDesktopToAsar() {
        this.log.info('packing .desktop to asar');
        return new Promise((resolve, reject) => {
            asar.createPackage(
                this.$.env.paths.desktopTmp.root,
                this.$.env.paths.electronApp.desktopAsar
            )
                .then(() => {
                    this.log.verbose('clearing temporary .desktop');
                    this.$.utils
                        .rmWithRetries('-rf', this.$.env.paths.desktopTmp.root)
                        .then(() => {
                            resolve();
                        })
                        .catch((e) => {
                            reject(e);
                        });
                });
        });
    }

    /**
     * Re-reads and re-writes all non-JS files in desktopTmp to ensure OS page-cache
     * writes are committed to disk before @electron/asar reads them for packing.
     * Files copied via fs.cpSync may still be buffered when asar reads them,
     * causing null-byte corruption in the resulting archive.
     */
    flushDesktopTmpFiles() {
        this.log.info('flushing non-JS files in desktopTmp before packing');
        const tmpRoot = this.$.env.paths.desktopTmp.root;

        const flush = (dir) => {
            if (!fs.existsSync(dir)) {
                return;
            }
            fs.readdirSync(dir, { withFileTypes: true }).forEach((dirent) => {
                const full = path.join(dir, dirent.name);
                if (dirent.isDirectory()) {
                    flush(full);
                } else if (!dirent.name.endsWith('.js')) {
                    const buf = fs.readFileSync(full);
                    fs.writeFileSync(full, buf);
                    this.log.debug(`flushed ${path.relative(tmpRoot, full)}`);
                }
            });
        };

        flush(tmpRoot);
    }

    /**
     * Discovers files in the desktopTmp directory that should be present in desktop.asar.
     * Scans all files recursively and returns relative paths (using forward slashes).
     * Call this before packDesktopToAsar() while desktopTmp still exists.
     *
     * @returns {Array<String>} - list of relative file paths discovered from source .desktop
     */
    discoverDesktopAsarFiles() {
        const tmpRoot = this.$.env.paths.desktopTmp.root;
        const discovered = [];

        const scanDir = (dir) => {
            if (!fs.existsSync(dir)) {
                return;
            }
            fs.readdirSync(dir, { withFileTypes: true }).forEach((dirent) => {
                const full = path.join(dir, dirent.name);
                if (dirent.isDirectory()) {
                    scanDir(full);
                } else {
                    discovered.push(path.relative(tmpRoot, full).replace(/\\/g, '/'));
                }
            });
        };

        scanDir(tmpRoot);
        return discovered;
    }

    /**
     * Validates that desktop.asar contains required files after packing.
     * Always checks settings.json and desktop.js. Also validates any
     * dynamically discovered files passed in via the discoveredFiles parameter.
     * Throws an error if any required file is missing so the build fails early.
     *
     * @param {Array<String>} discoveredFiles - files discovered from source .desktop before packing
     */
    validateDesktopAsar(discoveredFiles = []) {
        const asarPath = this.$.env.paths.electronApp.desktopAsar;
        this.log.info('validating desktop.asar contents');
        let files;
        try {
            files = asar.listPackage(asarPath, { isPack: false });
        } catch (e) {
            throw new Error(`failed to read desktop.asar for validation: ${e}`);
        }

        // Normalize asar paths — @electron/asar prefixes entries with '/'
        const normalizedAsarFiles = new Set(files.map((f) => f.replace(/^\//, '')));

        // Always-required files
        const alwaysRequired = ['settings.json', 'desktop.js'];

        // Merge with dynamically discovered files (deduped via Set)
        const allRequired = [...new Set([...alwaysRequired, ...discoveredFiles])];

        const missing = allRequired.filter((file) => !normalizedAsarFiles.has(file));
        if (missing.length > 0) {
            throw new Error(`desktop.asar validation failed: missing files: ${missing.join(', ')}`);
        }
        this.log.verbose(`desktop.asar validation passed (${allRequired.length} files verified)`);

        // A4: Validate settings.json has valid JSON content.
        let settingsContent;
        try {
            settingsContent = asar.extractFile(asarPath, 'settings.json');
        } catch (e) {
            throw new Error(`desktop.asar validation failed: could not extract settings.json: ${e}`);
        }
        let parsedSettings;
        try {
            parsedSettings = JSON.parse(settingsContent.toString('utf8'));
        } catch {
            throw new Error('desktop.asar validation failed: settings.json is not valid JSON');
        }
        if (!parsedSettings || typeof parsedSettings !== 'object') {
            throw new Error('desktop.asar validation failed: settings.json is not valid JSON');
        }

        // A4: Validate desktop.js is non-empty.
        let desktopJsContent;
        try {
            desktopJsContent = asar.extractFile(asarPath, 'desktop.js');
        } catch (e) {
            throw new Error(`desktop.asar validation failed: could not extract desktop.js: ${e}`);
        }
        if (!desktopJsContent || desktopJsContent.toString('utf8').trim().length === 0) {
            throw new Error('desktop.asar validation failed: desktop.js is empty');
        }

        this.log.verbose('A4 desktop.asar content validation passed: settings.json valid, desktop.js non-empty');
        this.validationGatesPassed.push('A4 desktop.asar content');
    }

    /**
     * Makes a temporary copy of .desktop.
     */
    copyDesktopToDesktopTemp() {
        this.log.verbose('copying .desktop to temporary location');
        fs.cpSync(this.$.env.paths.desktop.root, this.$.env.paths.desktopTmp.root, { recursive: true });
        // Remove test files.
        const walkAndDelete = (dir) => {
            fs.readdirSync(dir, { withFileTypes: true }).forEach((dirent) => {
                const full = path.join(dir, dirent.name);
                if (dirent.isDirectory()) {
                    walkAndDelete(full);
                } else if (dirent.name.endsWith('.test.js')) {
                    fs.rmSync(full, { force: true });
                }
            });
        };
        walkAndDelete(this.$.env.paths.desktopTmp.root);
    }

    /**
     * Runs babel and uglify over .desktop if requested.
     */
    async transpileAndMinify() {
        this.log.info('transpiling and uglifying');

        const settings = this.$.desktop.getSettings();
        const options = 'uglifyOptions' in settings ? settings.uglifyOptions : {};
        const presetEnvResolver = (presetEnv && typeof presetEnv === 'object' && presetEnv.default)
            ? presetEnv.default
            : presetEnv;

        const uglifyingEnabled = 'uglify' in settings && !!settings.uglify;

        const desktopFiles = fs.existsSync(this.$.env.paths.desktopTmp.root)
            ? (await this.$.utils.readDir(this.$.env.paths.desktopTmp.root)).data
            : [];
        const skeletonAppFiles = fs.existsSync(this.$.env.paths.electronApp.appRoot)
            ? (await this.$.utils.readDir(this.$.env.paths.electronApp.appRoot)).data
            : [];
        const files = desktopFiles.concat(skeletonAppFiles);

        // eslint-disable-next-line no-restricted-syntax
        for (const file of files) {
            if (file.endsWith('.js')) {
                let { code } = transformFileSync(file, {
                    babelrc: false,
                    configFile: false,
                    presets: [[presetEnvResolver, { targets: { node: 'current' }, modules: 'commonjs' }]]
                });

                code = code
                    .replace(/import\.meta\.url/g, '__filename')
                    .replace(/fileURLToPath\(__filename\)/g, '__filename')
                    .replace(/\(0,\s*[_$a-zA-Z0-9]+\.fileURLToPath\)\(__filename\)/g, '__filename');

                if (settings.env === 'prod' && uglifyingEnabled) {
                    try {
                        // eslint-disable-next-line no-await-in-loop
                        const result = await uglify.minify(code, options);
                        code = result.code;
                    } catch (e) {
                        throw new Error(e);
                    }
                }
                fs.writeFileSync(file, code);
            }
        }
    }

    /**
     * Moves all the files that should not be packed into asar into a safe location which is the
     * 'extracted' dir in the electron app.
     */
    async excludeFilesFromArchive() {
        this.log.info('excluding files from packing');

        // Ensure empty `extracted` dir

        try {
            await this.$.utils.rmWithRetries('-rf', this.$.env.paths.electronApp.extracted);
        } catch (e) {
            throw new Error(e);
        }

        fs.mkdirSync(this.$.env.paths.electronApp.extracted);

        const configs = this.$.desktop.gatherModuleConfigs();

        // Move files that should not be asar'ed.
        configs.forEach((config) => {
            const moduleConfig = config;
            if ('extract' in moduleConfig) {
                if (!Array.isArray(moduleConfig.extract)) {
                    moduleConfig.extract = [moduleConfig.extract];
                }
                moduleConfig.extract.forEach((file) => {
                    this.log.debug(`excluding ${file} from ${config.name}`);
                    const filePath = path.join(
                        this.$.env.paths.desktopTmp.modules, moduleConfig.dirName, file
                    );
                    const destinationPath = path.join(
                        this.$.env.paths.electronApp.extracted, moduleConfig.dirName
                    );

                    if (!this.$.utils.exists(destinationPath)) {
                        fs.mkdirSync(destinationPath);
                    }
                    fs.renameSync(filePath, path.join(destinationPath, path.basename(filePath)));
                });
            }
        });
    }
}
