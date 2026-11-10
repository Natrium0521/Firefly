type AppSettings = {
    Debug: boolean;
    CloseDirectly: boolean;
    ThemeColor: [number, number, number];
    LastAchievementUid: string;
    LastGachaUid: string;
    SidebarCollapsed: boolean;
    CheckUpdateOnLaunch: boolean;
};

type UpdateStrategy = 'patch' | 'full';

type UpdateCheckState = 'need_update' | 'is_latest' | 'check_failed';

type UpdateDownloadState = 'downloading' | 'downloaded' | 'cancelled' | 'interrupted' | 'failed';

type UpdatePlanSummary = {
    strategy: UpdateStrategy;
    patchCount: number;
    totalSize: number;
    fromVersion: string;
    toVersion: string;
};

type UpdateCheckResult = {
    state: UpdateCheckState;
    currentVersion: string;
    latestVersion: string;
    changelog: string;
    message: string;
    plan?: UpdatePlanSummary;
};

type UpdateDownloadInfo = {
    state: UpdateDownloadState | null;
    progress: number;
    speed: number;
    downloadedSize: number;
    totalSize: number;
    fileIndex: number;
    fileCount: number;
    fileProgress: number;
};

type UpdateResult = 'patch failed' | 'no update file' | 'CRC32 verification failed' | 'updating';
