import * as chai from 'chai';
import dirty from 'dirty-chai';
import sinonChai from 'sinon-chai';
import path from 'path';
import fs from 'fs';
import shell from 'shelljs';
import * as asar from '@electron/asar';

import {
    createTestInstance, StubLog, getModuleJson, saveModuleJson
} from '../helpers/meteorDesktop.js';
import paths from '../helpers/paths.js';

chai.use(sinonChai);
chai.use(dirty);
const { describe, it } = global;
const { expect } = chai;

describe('electronApp', () => {
    let MeteorDesktop;
    let logStub;

    beforeEach(() => {
        MeteorDesktop = createTestInstance();
        shell.cp('-rf', paths.fixtures.desktop, paths.testProjectInstallPath);
        shell.mkdir(MeteorDesktop.env.paths.electronApp.root);
        logStub = new StubLog(MeteorDesktop.electronApp, 'info');
    });

    afterEach(() => {
        logStub.restore();
        shell.rm('-rf', paths.testProjectInstallPath);
    });

    describe('#packDesktopToAsar', () => {
        it('should make desktop.asar from .desktop', (done) => {
            MeteorDesktop.electronApp.copyDesktopToDesktopTemp();
            MeteorDesktop.electronApp.packDesktopToAsar().then(() => {
                expect(fs.existsSync(MeteorDesktop.env.paths.electronApp.desktopAsar)).to.be.true();
                const files = asar.listPackage(MeteorDesktop.env.paths.electronApp.desktopAsar, { isPack: false });
                const expected = ['desktop.js', 'settings.json', 'modules', 'assets'];
                expect(files).to.include.members(
                    expected.map((expectedPath) => path.sep + expectedPath)
                );
                done();
            }).catch((e) => { done(e); });
        });
    });

    describe('#packSkeletonToAsar', () => {
        const setupSkeletonFixture = (isProd) => {
            MeteorDesktop.env.options.production = isProd;
            const { electronApp } = MeteorDesktop.env.paths;
            fs.mkdirSync(path.join(electronApp.appRoot, '.dot'), { recursive: true });
            fs.mkdirSync(path.join(electronApp.nodeModules, 'pkg', 'dist'), { recursive: true });
            fs.writeFileSync(path.join(electronApp.root, 'package.json'), JSON.stringify({ name: 'test', dependencies: {} }));
            fs.writeFileSync(path.join(electronApp.appRoot, 'index.js'), 'console.log("app");');
            fs.writeFileSync(path.join(electronApp.appRoot, '.dot', 'hidden.map'), '{}');
            fs.writeFileSync(path.join(electronApp.nodeModules, 'pkg', 'dist', 'dep.js'), 'module.exports = 1;');
            fs.writeFileSync(path.join(electronApp.nodeModules, 'pkg', 'dist', 'dep.js.map'), '{"version":3}');
            fs.writeFileSync(path.join(electronApp.nodeModules, 'pkg', 'dist', 'UPPER.JS.MAP'), '{"version":3}');
            return MeteorDesktop;
        };

        it('excludes .map files from app.asar in production without deleting node_modules maps on disk', async () => {
            const prodInstance = setupSkeletonFixture(true);
            const { electronApp } = prodInstance.env.paths;
            await prodInstance.electronApp.packSkeletonToAsar();
            asar.uncache(electronApp.appAsar);

            const packed = asar.listPackage(electronApp.appAsar, { isPack: false });
            expect(packed).to.include(`${path.sep}index.js`);
            expect(packed).to.include(path.join(path.sep, 'node_modules', 'pkg', 'dist', 'dep.js'));
            expect(packed.filter((f) => /\.map$/i.test(f))).to.deep.equal([]);

            expect(fs.existsSync(path.join(electronApp.nodeModules, 'pkg', 'dist', 'dep.js.map'))).to.be.true();
            expect(fs.existsSync(path.join(electronApp.nodeModules, 'pkg', 'dist', 'UPPER.JS.MAP'))).to.be.true();
        });

        it('keeps .map files in app.asar on non-production builds', async () => {
            const devInstance = setupSkeletonFixture(false);
            const { electronApp } = devInstance.env.paths;
            await devInstance.electronApp.packSkeletonToAsar();
            asar.uncache(electronApp.appAsar);

            const packed = asar.listPackage(electronApp.appAsar, { isPack: false });
            expect(packed.filter((f) => /\.map$/i.test(f))).to.have.lengthOf(3);
        });
    });

    describe('#updatePackageJsonFields', () => {
        it('should update fields according to settings.packageJsonFields', () => {
            MeteorDesktop.electronApp.updatePackageJsonFields();
            const packageJson = JSON.parse(
                fs.readFileSync(MeteorDesktop.env.paths.electronApp.packageJson, 'utf-8')
            );
            expect(packageJson.description).to.be.equal('My Meteor App');
            expect(packageJson.private).to.be.true();
            expect(packageJson.author).to.be.equal('Me, Myself And I');
            expect(packageJson.name).to.be.equal('MyMeteorApp');
            logStub.restore();
        });
    });

    describe('#updateDependencies', () => {
        it('should update dependencies list', () => {
            MeteorDesktop.electronApp.packageJson = {};
            MeteorDesktop.electronApp.updateDependenciesList();
            const packageJson = JSON.parse(
                fs.readFileSync(MeteorDesktop.env.paths.electronApp.packageJson, 'utf-8')
            );
            expect(packageJson.dependencies).to.have.a.property('some-package', '1.2.3');
            expect(packageJson.dependencies).to.have.a.property(
                'meteor-desktop-splash-screen', '0.3.0'
            );
            expect(packageJson.dependencies).to.have.a.property('dependency', '1.0.1');
            expect(packageJson.dependencies).to.have.a.property('dependency2', '0.0.5');
        });

        function testUpdateDependenciesError(module, dependency, version, match) {
            logStub.restore();
            logStub = new StubLog(MeteorDesktop.electronApp, ['info'], true);
            const moduleJson = getModuleJson(module);
            moduleJson.dependencies[dependency] = version;
            saveModuleJson(module, moduleJson);
            MeteorDesktop.electronApp.packageJson = {};
            MeteorDesktop.electronApp.updatePackageJsonFields();
            let err = null;
            try {
                MeteorDesktop.electronApp.updateDependenciesList();
            } catch (e) {
                err = e;
            }
            expect(err.message).to.match(match);
        }

        it('should report error on dependency version range', () => {
            testUpdateDependenciesError('someModule', 'someDep', '^1.2.0', /semver ranges/);
        });
        it('should report error on dependency conflict', () => {
            testUpdateDependenciesError(
                'someModule2', 'dependency', '0.2.0', /found to be conflicting/
            );
        });
        it('should report error dependency conflict with core', () => {
            testUpdateDependenciesError(
                'someModule', 'connect', '0.2.0', /found to be conflicting/
            );
        });
    });
});
