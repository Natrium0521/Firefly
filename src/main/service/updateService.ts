import { BrowserWindow, app, net } from 'electron';
import path from 'path';
import fs from 'fs';
import { exec } from 'child_process';
import configService from './configService';
import { ReleaseInfo, UpdatePlan, compareVersion, getLatestRelease, normalizeVersion, parseReleases, planUpdate, summarizePlan } from './updateRelease';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const bsdiff = require('../static/node/bsdiff.node');

const RELEASE_API = 'https://api.github.com/repos/Natrium0521/Firefly/releases';
const RELEASES_PER_PAGE = 100;
const MAX_RELEASE_PAGES = 3;
const CACHE_TTL = 30 * 60 * 1000;
const DOWNLOAD_START_TIMEOUT = 30 * 1000;

type DownloadTask = { name: string; size: number; url: string; filePath: string };

class UpdateService {
    private exePath: string;
    private resourcesPath: string;
    private updateDir: string;
    private cacheDir: string;
    private cachePath: string;

    private releases: ReleaseInfo[] = [];
    private releasesEtag: string = null;
    private releasesTime = 0;
    private fetching: Promise<void> = null;

    private plan: UpdatePlan = null;

    private mainWindow: BrowserWindow;
    private downloadTasks: DownloadTask[] = [];
    private downloadIndex = 0;
    private downloadItem: Electron.DownloadItem = null;
    private downloadState: UpdateDownloadState = null;
    private downloadedBytes = 0;
    private currentBytes = 0;
    private downloadSpeed = 0;
    private lastTime = 0;
    private lastBytes = 0;

    constructor() {
        this.exePath = process.execPath;
        this.resourcesPath = path.join(this.exePath, '../resources');
        this.updateDir = path.join(this.resourcesPath, 'update');
        this.cacheDir = path.join(configService.getAppDataPath(), 'update');
        this.cachePath = path.join(this.cacheDir, 'updateCache.json');
        this.loadCache();
    }

    public async checkUpdate(force = false): Promise<UpdateCheckResult> {
        const currentVersion = normalizeVersion(app.getVersion());
        let stale = false;
        try {
            await this.ensureReleases(force);
        } catch (error) {
            if (!this.releases.length) {
                return {
                    state: 'check_failed',
                    currentVersion,
                    latestVersion: '',
                    changelog: '',
                    message: this.describeError(error),
                };
            }
            stale = true;
        }
        this.plan = null;
        const latest = getLatestRelease(this.releases);
        if (!latest) {
            return {
                state: 'check_failed',
                currentVersion,
                latestVersion: '',
                changelog: '',
                message: '无法获取版本信息<br>请检查网络连接',
            };
        }
        const result: UpdateCheckResult = {
            state: compareVersion(currentVersion, latest.version) >= 0 ? 'is_latest' : 'need_update',
            currentVersion,
            latestVersion: latest.version,
            changelog: latest.changelog,
            message: stale ? '请求失败，使用的是上次检查结果' : '',
        };
        if (result.state === 'need_update') {
            this.plan = planUpdate(this.releases, currentVersion);
            if (!this.plan) {
                return {
                    state: 'check_failed',
                    currentVersion,
                    latestVersion: latest.version,
                    changelog: latest.changelog,
                    message: '未找到可用的更新文件<br>请前往 GitHub 下载',
                };
            }
            result.plan = summarizePlan(this.plan);
        }
        return result;
    }

    public async doDownload() {
        if (!this.plan || this.downloadState === 'downloading') return;
        const files = this.plan.strategy === 'patch' ? this.plan.steps : [this.plan.full];
        const tasks: DownloadTask[] = files.map((file) => ({
            name: file.name,
            size: file.size,
            url: file.url,
            filePath: path.join(this.updateDir, this.safeFileName(file.name)),
        }));
        fs.rmSync(this.updateDir, { recursive: true, force: true });
        fs.mkdirSync(this.updateDir, { recursive: true });
        this.downloadTasks = tasks;
        this.downloadIndex = 0;
        this.downloadedBytes = 0;
        this.currentBytes = 0;
        this.downloadSpeed = 0;
        this.downloadState = 'downloading';
        this.runDownloadQueue();
    }

    public async doUpdate(): Promise<UpdateResult> {
        const plan = this.plan;
        if (!plan) return 'no update file';
        process.noAsar = true;
        const originAsarPath = path.join(this.resourcesPath, 'app.asar');
        const updateAsarPath = path.join(this.resourcesPath, 'update.asar');
        fs.rmSync(updateAsarPath, { force: true });
        if (plan.strategy === 'patch') {
            let inputPath = originAsarPath;
            for (let i = 0; i < plan.steps.length; i++) {
                const patchPath = path.join(this.updateDir, this.safeFileName(plan.steps[i].name));
                if (!fs.existsSync(patchPath)) return this.failUpdate('no update file');
                const outputPath = i === plan.steps.length - 1 ? updateAsarPath : path.join(this.updateDir, `step_${i}.asar`);
                try {
                    bsdiff.patchSync(inputPath, outputPath, patchPath);
                } catch (e) {
                    return this.failUpdate('patch failed');
                }
                if (inputPath !== originAsarPath) fs.rmSync(inputPath, { force: true });
                inputPath = outputPath;
            }
        } else {
            const fullPath = path.join(this.updateDir, this.safeFileName(plan.full.name));
            if (!fs.existsSync(fullPath)) return this.failUpdate('no update file');
            fs.renameSync(fullPath, updateAsarPath);
        }
        if (!fs.existsSync(updateAsarPath)) return this.failUpdate('no update file');
        if (this.calcCRC32(updateAsarPath) !== plan.targetHash) return this.failUpdate('CRC32 verification failed');
        fs.rmSync(this.updateDir, { recursive: true, force: true });

        const psContent = `
            $ErrorActionPreference = 'SilentlyContinue'
            Set-Location -LiteralPath $PSScriptRoot
            Write-Host "Killing Firefly.exe PID: ${process.pid}"
            Stop-Process -Id ${process.pid} -Force
            
            while(Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue){
                Write-Host "Waiting for Firefly.exe to completely exit"
                Start-Sleep -Seconds 1
            }
            
            Write-Host "Replacing files"
            Remove-Item -Force resources\\app.asar
            Rename-Item resources\\update.asar app.asar
            
            Write-Host "Starting Firefly.exe"
            Start-Process -FilePath (Join-Path $PSScriptRoot 'Firefly.exe')
            
            Write-Host "Cleaning up"
            Remove-Item $MyInvocation.MyCommand.Path -Force
        `;
        const psPath = path.join(this.exePath, '../update.ps1');
        fs.writeFileSync(psPath, psContent, 'utf-8');
        setTimeout(() => exec(`powershell.exe -File "${psPath}"`));
        return 'updating';
    }

    public async cancelDownload() {
        if (this.downloadState !== 'downloading') return;
        this.downloadState = 'cancelled';
        this.downloadItem?.cancel();
    }

    public async getDownloadInfo(): Promise<UpdateDownloadInfo> {
        const totalSize = this.plan?.totalSize ?? 0;
        return {
            state: this.downloadState,
            progress: totalSize ? Math.min((this.downloadedBytes + this.currentBytes) / totalSize, 1) : 0,
            speed: this.downloadSpeed,
            downloadedSize: Math.min(this.downloadedBytes + this.currentBytes, totalSize),
            totalSize,
            fileIndex: Math.min(this.downloadIndex + 1, this.downloadTasks.length),
            fileCount: this.downloadTasks.length,
            fileProgress: this.downloadTasks[this.downloadIndex]?.size ? this.currentBytes / this.downloadTasks[this.downloadIndex].size : 0,
        };
    }

    private async runDownloadQueue() {
        for (let i = 0; i < this.downloadTasks.length; i++) {
            if (this.downloadState !== 'downloading') return;
            this.downloadIndex = i;
            this.currentBytes = 0;
            if (!(await this.downloadFile(this.downloadTasks[i]))) return;
            this.downloadedBytes += this.downloadTasks[i].size;
        }
        this.currentBytes = 0;
        this.downloadedBytes = this.plan?.totalSize ?? this.downloadedBytes;
        if (this.downloadState === 'downloading') this.downloadState = 'downloaded';
    }

    private downloadFile(task: DownloadTask): Promise<boolean> {
        return new Promise((resolve) => {
            if (fs.existsSync(task.filePath) && fs.statSync(task.filePath).size === task.size) {
                this.currentBytes = task.size;
                resolve(true);
                return;
            }
            const window = this.getMainWindow();
            if (!window) {
                this.downloadState = 'failed';
                resolve(false);
                return;
            }
            const session = window.webContents.session;
            let settled = false;
            const finish = (success: boolean) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(success);
            };
            const timer = setTimeout(() => {
                session.removeListener('will-download', onWillDownload);
                this.downloadState = 'failed';
                finish(false);
            }, DOWNLOAD_START_TIMEOUT);
            const onWillDownload = (event: Electron.Event, item: Electron.DownloadItem) => {
                clearTimeout(timer);
                if (this.downloadState !== 'downloading') {
                    item.cancel();
                    finish(false);
                    return;
                }
                this.downloadItem = item;
                item.setSavePath(task.filePath);
                this.lastTime = Date.now();
                this.lastBytes = 0;
                item.on('updated', (event, state) => {
                    if (state !== 'progressing') return;
                    this.currentBytes = item.getReceivedBytes();
                    if (Date.now() - this.lastTime > 200) {
                        this.downloadSpeed = ((item.getReceivedBytes() - this.lastBytes) / (Date.now() - this.lastTime)) * 1000;
                        this.lastTime = Date.now();
                        this.lastBytes = item.getReceivedBytes();
                    }
                });
                item.once('done', (event, state) => {
                    this.downloadItem = null;
                    this.downloadSpeed = 0;
                    if (state === 'completed') {
                        this.currentBytes = task.size;
                        finish(true);
                        return;
                    }
                    if (this.downloadState === 'downloading') this.downloadState = state === 'cancelled' ? 'cancelled' : state === 'interrupted' ? 'interrupted' : 'failed';
                    finish(false);
                });
            };
            session.once('will-download', onWillDownload);
            window.webContents.downloadURL(task.url);
        });
    }

    private async ensureReleases(force: boolean) {
        if (!force && this.releases.length && Date.now() - this.releasesTime < CACHE_TTL) return;
        if (!this.fetching) {
            this.fetching = this.fetchReleases().finally(() => {
                this.fetching = null;
            });
        }
        return this.fetching;
    }

    private async fetchReleases() {
        const currentVersion = normalizeVersion(app.getVersion());
        let releases: ReleaseInfo[] = [];
        for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
            const headers: Record<string, string> = {
                accept: 'application/vnd.github+json',
                'x-github-api-version': '2022-11-28',
                'cache-control': 'no-cache',
            };
            if (page === 1 && this.releasesEtag) headers['if-none-match'] = this.releasesEtag;
            const response = await net.fetch(`${RELEASE_API}?per_page=${RELEASES_PER_PAGE}&page=${page}`, { headers });
            if (page === 1) {
                if (response.status === 304) {
                    this.releasesTime = Date.now();
                    this.saveCache();
                    return;
                }
                if (!response.ok) throw new Error(await this.describeResponse(response));
                this.releasesEtag = response.headers.get('etag');
            } else if (!response.ok) {
                break;
            }
            const data = await response.json();
            if (!Array.isArray(data)) break;
            releases = releases.concat(parseReleases(data));
            if (data.length < RELEASES_PER_PAGE) break;
            const oldest = releases.length ? releases[releases.length - 1].version : currentVersion;
            if (compareVersion(oldest, currentVersion) <= 0) break;
        }
        if (releases.length) {
            this.releases = releases;
            this.releasesTime = Date.now();
            this.saveCache();
        }
    }

    private async describeResponse(response: Response) {
        if (response.headers.get('x-ratelimit-remaining') === '0' || response.status === 429) return 'API rate limit exceeded';
        let message = `HTTP ${response.status}`;
        try {
            const body = await response.json();
            if (body && body['message']) message = String(body['message']);
        } catch (e) {
            // no-op
        }
        return message;
    }

    private describeError(error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return /rate limit/i.test(message) ? 'API请求次数超限<br>请尝试更换代理或直接访问GitHub' : '无法获取最新版本<br>请检查网络连接';
    }

    private failUpdate(result: UpdateResult): UpdateResult {
        this.downloadState = 'failed';
        try {
            fs.rmSync(this.updateDir, { recursive: true, force: true });
        } catch (e) {
            // no-op
        }
        return result;
    }

    private getMainWindow() {
        if (!this.mainWindow || this.mainWindow.isDestroyed()) {
            this.mainWindow = BrowserWindow.getAllWindows().find((window) => !window.isDestroyed()) ?? null;
        }
        return this.mainWindow;
    }

    private safeFileName(name: string) {
        return name.replace(/[\\/:*?"<>|]/g, '_');
    }

    private ensureDir(dirPath: string) {
        if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
    }

    private loadCache() {
        try {
            if (!fs.existsSync(this.cachePath)) return;
            const cache = JSON.parse(fs.readFileSync(this.cachePath, 'utf-8'));
            if (Array.isArray(cache['releases']) && cache['releases'].length) {
                this.releases = cache['releases'];
                this.releasesEtag = cache['etag'] ?? null;
                this.releasesTime = Number(cache['fetchedAt'] ?? 0);
            }
        } catch (e) {
            // no-op
        }
    }

    private saveCache() {
        try {
            this.ensureDir(this.cacheDir);
            fs.writeFileSync(this.cachePath, JSON.stringify({ etag: this.releasesEtag, fetchedAt: this.releasesTime, releases: this.releases }), 'utf-8');
        } catch (e) {
            // no-op
        }
    }

    private calcCRC32(filePath: string) {
        const table = new Uint32Array(256);
        for (let i = 0; i < 256; i++) {
            let c = i;
            for (let j = 0; j < 8; j++) {
                if (c & 1) {
                    c = 0xedb88320 ^ (c >>> 1);
                } else {
                    c = c >>> 1;
                }
            }
            table[i] = c;
        }
        const fileContent = fs.readFileSync(filePath);
        let crc = 0xffffffff;
        for (let i = 0; i < fileContent.length; i++) {
            crc = (crc >>> 8) ^ table[(crc ^ fileContent[i]) & 0xff];
        }
        crc = (crc ^ 0xffffffff) >>> 0;
        return crc.toString(16).padStart(8, '0').toUpperCase();
    }
}

export default new UpdateService();
