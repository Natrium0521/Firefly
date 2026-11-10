export interface ReleaseAsset {
    name: string;
    size: number;
    url: string;
}

export interface ReleaseInfo {
    version: string;
    changelog: string;
    patches: ReleaseAsset[];
    asar: ReleaseAsset | null;
}

export interface UpdatePlanStep {
    from: string;
    to: string;
    name: string;
    size: number;
    url: string;
}

export interface UpdatePlan {
    strategy: UpdateStrategy;
    fromVersion: string;
    toVersion: string;
    targetHash: string;
    steps: UpdatePlanStep[];
    full: ReleaseAsset;
    totalSize: number;
}

const VERSION_PATTERN = /^\d+(\.\d+)*$/;
const PATCH_PATTERN = /^(\d+(?:\.\d+)*)_(\d+(?:\.\d+)*)\.patch$/;

export const normalizeVersion = (version: string): string => (version.startsWith('v') || version.startsWith('V') ? version.slice(1) : version);

export const isVersion = (version: string): boolean => VERSION_PATTERN.test(version);

export const compareVersion = (a: string, b: string): number => {
    const versionA = normalizeVersion(a)
        .split('.')
        .map((part) => Number.parseInt(part, 10) || 0);
    const versionB = normalizeVersion(b)
        .split('.')
        .map((part) => Number.parseInt(part, 10) || 0);
    const length = Math.max(versionA.length, versionB.length);
    for (let i = 0; i < length; i++) {
        const numA = versionA[i] ?? 0;
        const numB = versionB[i] ?? 0;
        if (numA !== numB) return numA < numB ? -1 : 1;
    }
    return 0;
};

export const parseReleases = (raw: unknown): ReleaseInfo[] => {
    if (!Array.isArray(raw)) return [];
    const releases: ReleaseInfo[] = [];
    raw.forEach((item) => {
        if (!item || item['draft'] || item['prerelease']) return;
        const version = normalizeVersion(String(item['tag_name'] ?? ''));
        if (!isVersion(version)) return;
        const patches: ReleaseAsset[] = [];
        let asar: ReleaseAsset = null;
        const assets = Array.isArray(item['assets']) ? item['assets'] : [];
        assets.forEach((asset) => {
            const name = String(asset['name'] ?? '');
            const url = String(asset['browser_download_url'] ?? '');
            const size = Number(asset['size'] ?? 0);
            if (!url) return;
            if (PATCH_PATTERN.test(name)) {
                patches.push({ name, size, url });
            } else if (/\.asar$/i.test(name)) {
                asar = { name, size, url };
            }
        });
        releases.push({ version, changelog: String(item['body'] ?? ''), patches, asar });
    });
    return releases;
};

export const getLatestRelease = (releases: ReleaseInfo[]): ReleaseInfo | null => {
    return releases.reduce<ReleaseInfo>((latest, release) => (!latest || compareVersion(release.version, latest.version) > 0 ? release : latest), null);
};

export const planUpdate = (releases: ReleaseInfo[], currentVersion: string): UpdatePlan | null => {
    const current = normalizeVersion(currentVersion);
    const latest = getLatestRelease(releases);
    if (!latest || !latest.asar) return null;
    if (compareVersion(current, latest.version) >= 0) return null;

    const patches = new Map<string, { from: string; to: string; asset: ReleaseAsset; canonical: boolean }>();
    releases.forEach((release) => {
        release.patches.forEach((asset) => {
            const matched = PATCH_PATTERN.exec(asset.name);
            if (!matched) return;
            const from = matched[1];
            const to = matched[2];
            if (compareVersion(from, to) >= 0) return;
            const canonical = compareVersion(release.version, to) === 0;
            const key = `${from}_${to}`;
            const exist = patches.get(key);
            if (exist && (exist.canonical || !canonical)) return;
            patches.set(key, { from, to, asset, canonical });
        });
    });

    const forward = new Map<string, { to: string; size: number; asset: ReleaseAsset }[]>();
    patches.forEach((patch) => {
        if (!forward.has(patch.from)) forward.set(patch.from, []);
        forward.get(patch.from).push({ to: patch.to, size: patch.asset.size, asset: patch.asset });
    });

    const hops = new Map<string, number>([[current, 0]]);
    const sizes = new Map<string, number>([[current, 0]]);
    const prev = new Map<string, { from: string; asset: ReleaseAsset }>();
    let frontier = [current];
    let hop = 0;
    while (frontier.length && !hops.has(latest.version)) {
        hop++;
        const next: string[] = [];
        frontier.forEach((from) => {
            (forward.get(from) ?? []).forEach((edge) => {
                const known = hops.get(edge.to);
                if (known !== undefined && known < hop) return;
                const size = sizes.get(from) + edge.size;
                if (sizes.get(edge.to) === undefined || size < sizes.get(edge.to)) {
                    sizes.set(edge.to, size);
                    prev.set(edge.to, { from, asset: edge.asset });
                }
                if (known === undefined) {
                    hops.set(edge.to, hop);
                    next.push(edge.to);
                }
            });
        });
        frontier = next;
    }

    const steps: UpdatePlanStep[] = [];
    let chainSize = 0;
    let reachable = hops.has(latest.version);
    let node = latest.version;
    while (reachable && node !== current) {
        const step = prev.get(node);
        if (!step) {
            reachable = false;
            break;
        }
        steps.push({ from: step.from, to: node, name: step.asset.name, size: step.asset.size, url: step.asset.url });
        chainSize += step.asset.size;
        node = step.from;
    }
    steps.reverse();

    const usePatch = reachable && steps.length > 0 && chainSize <= latest.asar.size;
    return {
        strategy: usePatch ? 'patch' : 'full',
        fromVersion: current,
        toVersion: latest.version,
        targetHash: latest.asar.name.replace(/\.asar$/i, '').toUpperCase(),
        steps: usePatch ? steps : [],
        full: latest.asar,
        totalSize: usePatch ? chainSize : latest.asar.size,
    };
};

export const summarizePlan = (plan: UpdatePlan): UpdatePlanSummary => ({
    strategy: plan.strategy,
    patchCount: plan.steps.length,
    totalSize: plan.totalSize,
    fromVersion: plan.fromVersion,
    toVersion: plan.toVersion,
});
