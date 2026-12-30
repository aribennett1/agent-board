"""Shared helpers for the cost-audit scripts (scripts/cost-audit/README.md). Read-only against the live telemetry and board DBs.

Paths come from the environment so the same scripts run on the box, on a snapshot copy, or on a test fixture:
  TELEMETRY_DB    telemetry store            (default /workspace/agent-board-data/telemetry.db)
  AGENT_BOARD_DB  board store                (default /workspace/agent-board-data/board.db)
  AB_AGENTS_DIR   runtime agent profiles     (default /home/box/agent-data/agents; optional, see bot_names)
  COST_AUDIT_SCRATCH  snapshot copies        (default scripts/cost-audit/.scratch, git-ignored)

Every database is opened with mode=ro, so nothing here can write the live stores.
Prices are the Dec 29 2026 fit (fit_prices.py, R^2 = 1.0000 for both bot models): $2/M input, $0.50/M cache read, $2/M cache write,
$6/M output. Turn-cost join constants mirror src/turn-costs.ts (LEAD 10 min, TAIL 2 min, GAP 30 min).
"""
import json
import os
import sqlite3
import sys
from bisect import bisect_right
from collections import defaultdict
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
TELEMETRY_DB = os.environ.get('TELEMETRY_DB') or '/workspace/agent-board-data/telemetry.db'
BOARD_DB = os.environ.get('AGENT_BOARD_DB') or '/workspace/agent-board-data/board.db'
AGENTS_DIR = os.environ.get('AB_AGENTS_DIR') or '/home/box/agent-data/agents'
SCRATCH = os.environ.get('COST_AUDIT_SCRATCH') or os.path.join(HERE, '.scratch')
SNAP = os.path.join(SCRATCH, 'telemetry-snap.db')

# cents per token
PRICE = {'input': 2e-4, 'cache_read': 0.5e-4, 'cache_write': 2e-4, 'output': 6e-4}
LEAD, TAIL, GAP = 600, 120, 1800
DISCOVERY = ('ab.help', 'ab.--help', 'ab.rules', 'ab.schema')
CONTEXT_ALERT_TOKENS = 300_000


def arg(name, default):
    """Return the value after command-line flag `name`, else `default`.

    >>> import sys; sys.argv = ['x', '--from', '2026-12-29T05:00']; arg('--from', 'd'), arg('--to', 'd')
    ('2026-12-29T05:00', 'd')
    """
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else default


def ts(s):
    """Parse an ISO-8601 UTC string (Z suffix allowed) and return POSIX seconds.

    >>> ts('2026-12-29T20:00:00Z') - ts('2026-12-29T19:59:00.000Z')
    60.0
    """
    return datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()


def iso(sec):
    """Format POSIX seconds as an ISO-8601 UTC string with milliseconds and a Z suffix.

    >>> iso(0)
    '1970-01-01T00:00:00.000Z'
    """
    return datetime.fromtimestamp(sec, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.') + f'{int(round(sec * 1000)) % 1000:03d}Z'


def connect(which='telemetry', snapshot=None):
    """Open a store read-only: 'telemetry' (TELEMETRY_DB, or the snapshot copy when `snapshot` or --snap is given) or 'board'.

    >>> import tempfile; p = os.path.join(tempfile.mkdtemp(), 't.db'); c = sqlite3.connect(p); _ = c.execute('create table x (a)'); c.commit(); os.environ['TELEMETRY_DB'] = p
    >>> connect('telemetry', snapshot=False).execute('select count(*) from x').fetchone()
    (0,)
    >>> connect('telemetry', snapshot=False).execute('insert into x values (1)')
    Traceback (most recent call last):
    ...
    sqlite3.OperationalError: attempt to write a readonly database
    """
    if which == 'board':
        path = BOARD_DB
    else:
        use_snap = ('--snap' in sys.argv) if snapshot is None else snapshot
        path = SNAP if use_snap else (os.environ.get('TELEMETRY_DB') or TELEMETRY_DB)
    db = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=10)
    return db


def bot_names(db=None):
    """Map each bot's main conversation id (agent UUID) to its board name.

    Reads AB_AGENTS_DIR/<id>/profile.json when readable; otherwise (or in addition) uses turn_attribution rows the collector wrote with
    session_kind = 'main', so the scripts also work where the runtime profiles are not readable.

    >>> import sqlite3; d = sqlite3.connect(':memory:'); _ = d.execute("create table turn_attribution (session_id, bot, session_kind)")
    >>> _ = d.execute("insert into turn_attribution values ('m1', 'QA', 'main'), ('sand-subagent-x', 'QA', 'subagent')")
    >>> os.environ['AB_AGENTS_DIR'] = '/nonexistent'; bot_names(d)
    {'m1': 'QA'}
    """
    names = {}
    agents = os.environ.get('AB_AGENTS_DIR') or AGENTS_DIR
    try:
        for d in os.listdir(agents):
            p = os.path.join(agents, d, 'profile.json')
            if os.path.exists(p):
                names[d] = json.load(open(p)).get('name') or d
    except OSError:
        pass
    if db is not None:
        try:
            for sid, bot in db.execute("select session_id, bot from turn_attribution where session_kind = 'main' and session_id is not null group by session_id"):
                names.setdefault(sid, bot)
        except sqlite3.Error:
            pass
    return names


def prompt_tokens(i, cr, cw):
    """Prompt size of one model step: input + cache read + cache write (None counts as 0).

    >>> prompt_tokens(10, None, 5)
    15
    """
    return (i or 0) + (cr or 0) + (cw or 0)


def load_steps(db, frm, to):
    """Provider steps in [frm, to) per conversation: {conversation_id: [(sec, prompt_tokens, cents), ...]} in time order.

    >>> d = sqlite3.connect(':memory:'); _ = d.execute('create table provider_usage_events (conversation_id, occurred_at, input_tokens, cache_read_tokens, cache_write_tokens, charged_cents)')
    >>> _ = d.execute("insert into provider_usage_events values ('c', '2026-12-29T20:00:00Z', 1, 2, 3, 4.5)"); dict(load_steps(d, '2026-12-29', '2026-12-30'))['c'][0][1:]
    (6, 4.5)
    """
    steps = defaultdict(list)
    for c, at, i, cr, cw, cents in db.execute(
            "select conversation_id, occurred_at, input_tokens, cache_read_tokens, cache_write_tokens, coalesce(charged_cents,0) "
            "from provider_usage_events where occurred_at >= ? and occurred_at < ? order by occurred_at", (frm, to)):
        steps[c or ''].append((ts(at), prompt_tokens(i, cr, cw), cents))
    return steps


def load_calls(db, frm, to, mains=()):
    """Bot `ab` calls in [frm, to) with a session id, as dicts (session, time, kind, ok, run id, bot, output bytes, args shape, main flag).

    >>> d = sqlite3.connect(':memory:'); _ = d.execute('create table events (source, kind, outcome, session_id, invocation_id, bot, occurred_at, meta, metrics)')
    >>> _ = d.execute("insert into events values ('ab_cli', 'ab.help', 'ok', 's', 'r', 'QA', '2026-12-29T20:00:00Z', '{\\"args_shape\\": [\\"--full\\"]}', '{\\"returned_bytes\\": 400}')")
    >>> c = load_calls(d, '2026-12-29', '2026-12-30')[0]; (c['kind'], c['ok'], c['rb'], c['full'])
    ('ab.help', True, 400, True)
    """
    out = []
    for sess, at, kind, outcome, inv, bot, meta, metrics in db.execute(
            "select session_id, occurred_at, kind, outcome, invocation_id, bot, meta, metrics from events where source='ab_cli' and bot is not null "
            "and session_id is not null and kind != 'turn.started' and occurred_at >= ? and occurred_at < ? order by occurred_at", (frm, to)):
        m = json.loads(meta or '{}')
        mt = json.loads(metrics or '{}')
        shape = m.get('args_shape') or []
        out.append(dict(sess=sess, t=ts(at), at=at, kind=kind, ok=outcome == 'ok', outcome=outcome, inv=inv, bot=bot,
                        same=bool(m.get('same_output_as_prev')), rep=bool(m.get('prev_same_uid')), help='--help' in shape, full='--full' in shape,
                        nargs=len([a for a in shape if not str(a).startswith('--')]), gap=mt.get('prev_same_gap_ms'),
                        rb=mt.get('returned_bytes') or mt.get('stdout_bytes') or 0, main=sess in mains))
    return out


def issuers(calls, steps, max_lag=120):
    """Issuing step per call: {call index: step index}, the last step of the same conversation at most `max_lag` s before the call;
    and how many calls each step issued ({(session, step index): n}).

    >>> s = {'c': [(0.0, 10, 1.0), (100.0, 20, 2.0)]}; issuers([{'sess': 'c', 't': 101.0}, {'sess': 'c', 't': 500.0}], s)
    ({0: 1}, {('c', 1): 1})
    """
    issuer, per_step = {}, defaultdict(int)
    for idx, c in enumerate(calls):
        st = steps.get(c['sess'])
        if not st:
            continue
        j = bisect_right([s[0] for s in st], c['t']) - 1
        if j >= 0 and c['t'] - st[j][0] <= max_lag:
            issuer[idx] = j
            per_step[(c['sess'], j)] += 1
    return issuer, dict(per_step)


def step_share(idx, calls, steps, issuer, per_step):
    """Cents of the step that issued call `idx`, split equally among the calls that step issued (0 when none found).

    >>> step_share(0, [{'sess': 'c'}], {'c': [(0, 0, 4.0)]}, {0: 0}, {('c', 0): 2})
    2.0
    """
    if idx not in issuer:
        return 0.0
    c = calls[idx]
    j = issuer[idx]
    return steps[c['sess']][j][2] / per_step[(c['sess'], j)]


def carry_cents(call, steps):
    """Cents a call's output (bytes / 4 tokens) costs later: once at the input price, then at the cache-read price on every later step of
    the conversation until the prompt shrinks by over 30% (compaction) or the conversation ends.

    >>> round(carry_cents({'sess': 'c', 't': 0.5, 'rb': 4000}, {'c': [(1, 100, 0), (2, 110, 0), (3, 20, 0)]}), 4)
    0.25
    """
    st = steps.get(call['sess'])
    tok = call['rb'] / 4
    if not st or not tok:
        return 0.0
    j = bisect_right([s[0] for s in st], call['t'])
    n, prev = 0, None
    for s in st[j:]:
        if prev is not None and s[1] < 0.7 * prev:
            break
        n += 1
        prev = s[1]
    return tok * PRICE['input'] + tok * PRICE['cache_read'] * max(n - 1, 0)


def pick_run(cl, t):
    """The run id a step at time `t` belongs to among a conversation's sorted (time, run id) ab calls `cl`, by the turn-costs rules
    (between two calls of one run less than GAP apart; else up to TAIL after a call; else up to LEAD before one), or None.

    >>> pick_run([(100, 'a'), (900, 'b')], 150), pick_run([(100, 'a'), (900, 'b')], 250), pick_run([(100, 'a'), (900, 'b')], 850)
    ('a', None, 'b')
    """
    times = [c[0] for c in cl]
    i = bisect_right(times, t)
    prev = cl[i - 1] if i > 0 else None
    nxt = cl[i] if i < len(cl) else None
    if prev and nxt and prev[1] == nxt[1] and nxt[0] - prev[0] <= GAP:
        return prev[1]
    if prev and t - prev[0] <= TAIL:
        return prev[1]
    if nxt and nxt[0] - t <= LEAD:
        return nxt[1]
    return None


def window_split(db, frm, to):
    """Where the provider spend of [frm, to) lands in the turn model, by step: {category: [steps, cents]} with categories in_window_turn,
    earlier_turn, later_turn, session_unassigned (bot session, no turn under the join rules), no_ab_conversation (no bot identity at all).

    >>> d = sqlite3.connect(':memory:'); _ = d.executescript('create table events (source, session_id, invocation_id, occurred_at, bot); create table bot_turns (session_id, invocation_id, started_at); create table provider_usage_events (conversation_id, occurred_at, charged_cents, usage_type)')
    >>> _ = d.execute("insert into provider_usage_events values ('x', '2026-12-29T20:00:01Z', 3, 'on-demand')"); window_split(d, '2026-12-29T20:00:00Z', '2026-12-29T21:00:00Z')
    {'no_ab_conversation': [1, 3]}
    """
    f0, t0 = ts(frm), ts(to)
    lo, hi = iso(f0 - GAP - LEAD - 86400), iso(t0 + GAP + LEAD)
    calls = defaultdict(list)
    for s, inv, at in db.execute("select session_id, invocation_id, occurred_at from events where source='ab_cli' and occurred_at >= ? and occurred_at < ? "
                                 "and session_id is not null and invocation_id is not null and bot is not null", (lo, hi)):
        calls[s].append((ts(at), inv))
    for v in calls.values():
        v.sort()
    start = {(s, inv): ts(st) for s, inv, st in db.execute("select session_id, invocation_id, min(started_at) from bot_turns where session_id is not null group by 1,2")}
    out = defaultdict(lambda: [0, 0])
    for c, at, cents in db.execute("select conversation_id, occurred_at, coalesce(charged_cents,0) from provider_usage_events where occurred_at >= ? and occurred_at < ?", (frm, to)):
        cl = calls.get(c)
        if not cl:
            k = 'no_ab_conversation'
        else:
            inv = pick_run(cl, ts(at))
            st = start.get((c, inv)) if inv else None
            k = 'session_unassigned' if st is None else ('earlier_turn' if st < f0 else ('later_turn' if st >= t0 else 'in_window_turn'))
        out[k][0] += 1
        out[k][1] += cents
    return {k: v for k, v in out.items()}
