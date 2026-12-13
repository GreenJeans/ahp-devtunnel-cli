// VENDORED, DO NOT EDIT. Upstream xdev/references.ts @ 51918bc4096db3d6875a2062e0c0affff11d5efb, comments stripped. Regenerate: scripts/vendor-xdev-core.mjs
export type Reference = {
    kind: 'changeset';
    domain: string;
    host: string | null;
    repo: string;
    commit: string;
    path?: string;
    qualified: boolean;
} | {
    kind: 'session';
    domain: string;
    host: string | null;
    session: string;
    qualified: boolean;
};
const SEG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const COMMIT = /^[0-9a-f]{7,64}$/;
const PATH = /^[^\s:]+$/;
export function resolveReference(ref: string, senderDomain: string): Reference | undefined {
    if (typeof ref !== 'string' || ref.length === 0 || ref.length > 1024 || !SEG.test(senderDomain))
        return undefined;
    if (!ref.includes('@')) {
        const segs = ref.split('/');
        const si = segs.indexOf('session');
        if (si === -1 || segs.some((s) => s.length === 0))
            return undefined;
        if (si !== segs.length - 2 || si > 2)
            return undefined;
        const id = segs[si + 1] ?? '';
        const pre = segs.slice(0, si);
        if (!SEG.test(id) || !pre.every((s) => SEG.test(s)))
            return undefined;
        const qualified = pre.length === 2;
        return { kind: 'session', domain: qualified ? (pre[0] ?? '') : senderDomain, host: pre.length >= 1 ? (pre[pre.length - 1] ?? null) : null, session: id, qualified };
    }
    const at = ref.indexOf('@');
    if (at === -1)
        return undefined;
    const head = ref.slice(0, at).split('/');
    const tail = ref.slice(at + 1);
    const colon = tail.indexOf(':');
    const commit = colon === -1 ? tail : tail.slice(0, colon);
    const path = colon === -1 ? undefined : tail.slice(colon + 1);
    if (head.length > 3 || !head.every((s) => SEG.test(s)) || !COMMIT.test(commit) || (path !== undefined && (!PATH.test(path) || path.split('/').includes('..'))))
        return undefined;
    const repo = head[head.length - 1] ?? '';
    const qualified = head.length === 3;
    return {
        kind: 'changeset',
        domain: qualified ? (head[0] ?? '') : senderDomain,
        host: head.length >= 2 ? (head[head.length - 2] ?? null) : null,
        repo,
        commit,
        ...(path !== undefined ? { path } : {}),
        qualified,
    };
}
