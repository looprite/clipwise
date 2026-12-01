#!/usr/bin/env node
// When a stopped capture's naming question is decided and when its window is
// on screen (SAA-260 step 5): prompt-flow.js, driven by events, with the
// actions it returns compared in order. No Electron, no files, no timers.
//
//   node check-prompt-flow.js
//
// The module is required inside main(), so on code without it every case is
// reported as a FAIL.

let failures = 0;
function check(name, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : `\n     ${detail}`}`);
    if (!ok) failures++;
}

function main() {
    let pf = null;
    let why = '';
    try {
        pf = require('./prompt-flow.js');
    } catch (err) {
        why = `module not present (${err.code || err.name})`;
    }
    const cases = [];
    const add = (name, fn) => cases.push([name, fn]);

    // Runs events from a state; returns the final state and every action, as
    // "do:token" strings (decide adds ":capped" when capped).
    const run = (events, state = null) => {
        let s = state || pf.initialState();
        const out = [];
        for (const [ev, now = 0] of events) {
            const r = pf.step(s, ev, now);
            s = r.state;
            for (const a of r.actions) out.push(`${a.do}:${a.token}${a.do === 'decide' && a.capped ? ':capped' : ''}`);
        }
        return { s, out };
    };
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const shown = (t) => [[{ type: 'stopped', token: t }], [{ type: 'naming', token: t }], [{ type: 'preview', token: t }], [{ type: 'decided', token: t, prompt: true }]];

    // --- the wait ---------------------------------------------------------------------
    add('1. a stopped capture is decided once both its naming data and its preview are in, not before', () => {
        const a = run([[{ type: 'stopped', token: 'A' }], [{ type: 'naming', token: 'A' }]]);
        const b = run([[{ type: 'preview', token: 'A' }]], a.s);
        return [same(a.out, []) && same(b.out, ['decide:A']), JSON.stringify({ a: a.out, b: b.out })];
    });
    add('2. the order they arrive in does not matter', () => {
        const r = run([[{ type: 'stopped', token: 'A' }], [{ type: 'preview', token: 'A' }], [{ type: 'naming', token: 'A' }]]);
        return [same(r.out, ['decide:A']), JSON.stringify(r.out)];
    });
    add('3. with neither in, nothing at 299 s; at 300 s it is decided, capped; naming data after that changes nothing', () => {
        const r = run([
            [{ type: 'stopped', token: 'A' }, 0],
            [{ type: 'tick' }, 299000],
            [{ type: 'tick' }, 300000],
            [{ type: 'naming', token: 'A' }, 301000],
            [{ type: 'preview', token: 'A' }, 302000],
            [{ type: 'tick' }, 600000],
        ]);
        return [same(r.out, ['decide:A:capped']), JSON.stringify(r.out)];
    });
    add('4. the cap is per capture: a later stop keeps waiting when an earlier one is capped', () => {
        const r = run([
            [{ type: 'stopped', token: 'A' }, 0],
            [{ type: 'stopped', token: 'B' }, 100000],
            [{ type: 'tick' }, 300000],
            [{ type: 'tick' }, 399999],
            [{ type: 'tick' }, 400000],
        ]);
        return [same(r.out, ['decide:A:capped', 'decide:B:capped']) && r.s.waiting.length === 0, JSON.stringify(r.out)];
    });
    add('5. the same stop sent twice is one wait', () => {
        const r = run([[{ type: 'stopped', token: 'A' }], [{ type: 'stopped', token: 'A' }], [{ type: 'naming', token: 'A' }], [{ type: 'preview', token: 'A' }]]);
        return [same(r.out, ['decide:A']), JSON.stringify(r.out)];
    });
    add('6. the cap is 300 s', () => [pf.WAIT_CAP_MS === 300000, String(pf.WAIT_CAP_MS)]);

    // --- the decision's outcome ----------------------------------------------------------
    add('7. decided with no prompt: answered, and no window', () => {
        const r = run([[{ type: 'decided', token: 'A', prompt: false }]]);
        return [same(r.out, ['answer:A']) && r.s.open === null, JSON.stringify(r)];
    });
    add('8. decided with a prompt and nothing open: shown', () => {
        const r = run([[{ type: 'decided', token: 'A', prompt: true }]]);
        return [same(r.out, ['show:A']) && r.s.open.token === 'A', JSON.stringify(r)];
    });

    // --- decision 3 -------------------------------------------------------------------------
    add('9. decision 3: a newer prompt due while the open one is untouched sends the open one to the tray, then shows itself', () => {
        const a = run(shown('A'));
        const b = run([[{ type: 'decided', token: 'B', prompt: true }]], a.s);
        return [same(b.out, ['to_tray:A', 'show:B']) && b.s.open.token === 'B' && b.s.queue.length === 0, JSON.stringify(b)];
    });
    add('10. control: with the open one touched, the newer one waits; when the open one closes it is shown', () => {
        const a = run([...shown('A'), [{ type: 'touched', token: 'A' }], [{ type: 'decided', token: 'B', prompt: true }]]);
        const b = run([[{ type: 'closed', token: 'A' }]], a.s);
        return [same(a.out, ['decide:A', 'show:A']) && same(a.s.queue, ['B']) && same(b.out, ['show:B']), JSON.stringify({ a: a.out, q: a.s.queue, b: b.out })];
    });
    add('11. the queue is served oldest first', () => {
        const r = run([
            [{ type: 'decided', token: 'A', prompt: true }], [{ type: 'touched', token: 'A' }],
            [{ type: 'decided', token: 'B', prompt: true }], [{ type: 'decided', token: 'C', prompt: true }],
            [{ type: 'closed', token: 'A' }],
        ]);
        return [same(r.out, ['show:A', 'show:B']) && same(r.s.queue, ['C']), JSON.stringify(r)];
    });
    add('12. a touch on a window that is not the open one changes nothing', () => {
        const r = run([[{ type: 'decided', token: 'A', prompt: true }], [{ type: 'touched', token: 'Z' }], [{ type: 'decided', token: 'B', prompt: true }]]);
        return [same(r.out, ['show:A', 'to_tray:A', 'show:B']), JSON.stringify(r.out)];
    });
    add('13. a queued prompt that closes some other way (Later from the tray) leaves the queue', () => {
        const r = run([
            [{ type: 'decided', token: 'A', prompt: true }], [{ type: 'touched', token: 'A' }],
            [{ type: 'decided', token: 'B', prompt: true }], [{ type: 'closed', token: 'B' }], [{ type: 'closed', token: 'A' }],
        ]);
        return [same(r.out, ['show:A']) && r.s.queue.length === 0 && r.s.open === null, JSON.stringify(r)];
    });

    // --- decision 4 -------------------------------------------------------------------------
    add('14. decision 4: a recording that starts hides the open window', () => {
        const r = run([[{ type: 'decided', token: 'A', prompt: true }], [{ type: 'recording_started' }]]);
        return [same(r.out, ['show:A', 'hide:A']) && r.s.open.hidden === true, JSON.stringify(r)];
    });
    add('15. while recording, a prompt that becomes due is not shown', () => {
        const r = run([[{ type: 'recording_started' }], [{ type: 'decided', token: 'B', prompt: true }]]);
        return [same(r.out, []) && same(r.s.queue, ['B']) && r.s.open === null, JSON.stringify(r)];
    });
    add('16. at the stop, an untouched hidden window with a prompt queued goes to the tray without being shown again; the queued one shows', () => {
        const r = run([
            [{ type: 'decided', token: 'A', prompt: true }], [{ type: 'recording_started' }],
            [{ type: 'decided', token: 'B', prompt: true }], [{ type: 'recording_stopped' }],
        ]);
        return [same(r.out, ['show:A', 'hide:A', 'to_tray:A', 'show:B']) && r.s.open.token === 'B' && !r.s.open.hidden, JSON.stringify(r.out)];
    });
    add('16a. with two queued: the untouched hidden one and the older queued one go to the tray, neither shown; only the newest shows', () => {
        const r = run([
            [{ type: 'decided', token: 'A', prompt: true }], [{ type: 'recording_started' }],
            [{ type: 'decided', token: 'B', prompt: true }], [{ type: 'decided', token: 'C', prompt: true }], [{ type: 'recording_stopped' }],
        ]);
        return [same(r.out, ['show:A', 'hide:A', 'to_tray:A', 'to_tray:B', 'show:C']) && r.s.queue.length === 0, JSON.stringify(r.out)];
    });
    add('16b. control: an untouched hidden window with nothing queued shows again at the stop', () => {
        const r = run([[{ type: 'decided', token: 'A', prompt: true }], [{ type: 'recording_started' }], [{ type: 'recording_stopped' }]]);
        return [same(r.out, ['show:A', 'hide:A', 'reveal:A']) && r.s.open.hidden === false, JSON.stringify(r.out)];
    });
    add('16c. with nothing open and two queued at the stop: the older goes to the tray unshown, the newer shows', () => {
        const r = run([[{ type: 'recording_started' }], [{ type: 'decided', token: 'B', prompt: true }], [{ type: 'decided', token: 'C', prompt: true }], [{ type: 'recording_stopped' }]]);
        return [same(r.out, ['to_tray:B', 'show:C']), JSON.stringify(r.out)];
    });
    add('17. control: touched before the recording, it shows again at the stop and keeps its place; the other waits', () => {
        const r = run([
            [{ type: 'decided', token: 'A', prompt: true }], [{ type: 'touched', token: 'A' }], [{ type: 'recording_started' }],
            [{ type: 'decided', token: 'B', prompt: true }], [{ type: 'recording_stopped' }],
        ]);
        return [same(r.out, ['show:A', 'hide:A', 'reveal:A']) && same(r.s.queue, ['B']) && r.s.open.token === 'A', JSON.stringify(r)];
    });
    add('18. with nothing open, a prompt due during a recording shows at the stop', () => {
        const r = run([[{ type: 'recording_started' }], [{ type: 'decided', token: 'B', prompt: true }], [{ type: 'recording_stopped' }]]);
        return [same(r.out, ['show:B']), JSON.stringify(r.out)];
    });
    add('19. a window closed during a recording shows nothing next until the stop', () => {
        const r = run([
            [{ type: 'decided', token: 'A', prompt: true }], [{ type: 'touched', token: 'A' }], [{ type: 'decided', token: 'B', prompt: true }],
            [{ type: 'recording_started' }], [{ type: 'closed', token: 'A' }],
        ]);
        const after = run([[{ type: 'recording_stopped' }]], r.s);
        return [same(r.out, ['show:A', 'hide:A']) && same(after.out, ['show:B']), JSON.stringify({ r: r.out, after: after.out })];
    });
    add('20. an answer with no prompt is written during a recording too (no window involved)', () => {
        const r = run([[{ type: 'recording_started' }], [{ type: 'decided', token: 'B', prompt: false }]]);
        return [same(r.out, ['answer:B']), JSON.stringify(r.out)];
    });

    // --- no window shown and sent to the tray in one step (Jon, 12-01) ---------------------
    // Every step of 20,000 seeded random events over five tokens, and every step
    // of the cases above re-run: no token is both shown (or revealed) and sent
    // to the tray in one step's actions.
    const conflicts = (actions) => {
        const up = new Set(actions.filter((a) => a.do === 'show' || a.do === 'reveal').map((a) => a.token));
        return actions.filter((a) => a.do === 'to_tray' && up.has(a.token)).map((a) => a.token);
    };
    const randomRun = (seed, n) => {
        let x = seed >>> 0;
        // The high bits: an LCG's low bits repeat in short cycles, which once
        // left whole event kinds out of the run.
        const rnd = (k) => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return (x >>> 16) % k; };
        const tokens = ['A', 'B', 'C', 'D', 'E'];
        let s = pf.initialState();
        let now = 0;
        const bad = [];
        const kinds = { show: 0, reveal: 0, to_tray: 0, hide: 0 };
        for (let i = 0; i < n; i++) {
            const t = tokens[rnd(tokens.length)];
            const ev = [
                { type: 'stopped', token: t }, { type: 'naming', token: t }, { type: 'preview', token: t }, { type: 'tick' },
                { type: 'decided', token: t, prompt: rnd(4) > 0 }, { type: 'touched', token: t }, { type: 'closed', token: t },
                { type: 'recording_started' }, { type: 'recording_stopped' }, { type: 'reopened', token: t },
            ][rnd(10)];
            now += rnd(120000);
            const r = pf.step(s, ev, now);
            for (const a of r.actions) if (a.do in kinds) kinds[a.do]++;
            const c = conflicts(r.actions);
            if (c.length) bad.push({ i, ev, actions: r.actions });
            s = r.state;
        }
        return { bad, kinds };
    };
    add('22. no step shows or reveals a window and sends the same one to the tray (20,000 random events, every kind of action seen)', () => {
        const { bad, kinds } = randomRun(20261201, 20000);
        return [bad.length === 0 && Object.values(kinds).every((k) => k > 0), JSON.stringify({ first: bad[0], kinds })];
    });
    add('22a. a prompt decided again while open or queued is not queued twice (what 22 first found)', () => {
        const r = run([
            [{ type: 'recording_started' }], [{ type: 'decided', token: 'C', prompt: true }], [{ type: 'decided', token: 'C', prompt: true }],
            [{ type: 'decided', token: 'D', prompt: true }], [{ type: 'decided', token: 'D', prompt: true }], [{ type: 'recording_stopped' }],
            [{ type: 'decided', token: 'D', prompt: true }],
        ]);
        return [same(r.out, ['to_tray:C', 'show:D']) && r.s.queue.length === 0 && r.s.open.token === 'D', JSON.stringify(r)];
    });
    add('23. control: the same test finds a step planted with show:A and to_tray:A', () =>
        [same(conflicts([{ do: 'reveal', token: 'A' }, { do: 'to_tray', token: 'A' }]), ['A']) && conflicts([{ do: 'to_tray', token: 'A' }, { do: 'show', token: 'B' }]).length === 0, '']);

    // --- the cap passed in, and windows the member opens (SAA-260 step 5, commit 6) -------
    add('24. a cap passed in (the check-only override) is the one the wait uses; with none, 300 s', () => {
        const short = run([[{ type: 'stopped', token: 'A' }, 0], [{ type: 'tick' }, 1999], [{ type: 'tick' }, 2000]], pf.initialState({ capMs: 2000 }));
        const usual = run([[{ type: 'stopped', token: 'A' }, 0], [{ type: 'tick' }, 2000]]);
        return [same(short.out, ['decide:A:capped']) && same(usual.out, []) && pf.initialState().capMs === 300000, JSON.stringify({ short: short.out, usual: usual.out })];
    });
    add('25. a window the member opened is open and touched: a prompt that becomes due waits, and shows when it closes', () => {
        const r = run([[{ type: 'reopened', token: 'R' }], [{ type: 'decided', token: 'B', prompt: true }]]);
        const after = run([[{ type: 'closed', token: 'R' }]], r.s);
        return [same(r.out, []) && same(r.s.queue, ['B']) && r.s.open.touched && same(after.out, ['show:B']), JSON.stringify({ r: r.out, after: after.out })];
    });
    add('26. control: a reopen while a prompt is open changes nothing', () => {
        const r = run([[{ type: 'decided', token: 'A', prompt: true }], [{ type: 'reopened', token: 'R' }]]);
        return [same(r.out, ['show:A']) && r.s.open.token === 'A' && !r.s.open.touched, JSON.stringify(r)];
    });

    // --- purity ---------------------------------------------------------------------------
    add('21. step leaves the state it was given as it was', () => {
        const a = run(shown('A'));
        const before = JSON.stringify(a.s);
        pf.step(a.s, { type: 'decided', token: 'B', prompt: true }, 0);
        pf.step(a.s, { type: 'recording_started' }, 0);
        return [JSON.stringify(a.s) === before, before];
    });

    for (const [name, fn] of cases) {
        if (!pf) { check(name, false, why); continue; }
        let result;
        try { result = fn(); } catch (err) { result = [false, `threw ${err.message}`]; }
        check(name, result[0], result[1]);
    }
    console.log(`\n${cases.length - failures}/${cases.length} passed`);
    process.exit(failures === 0 ? 0 : 1);
}

main();
