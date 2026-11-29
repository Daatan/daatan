#!/usr/bin/env python3
"""OpenRouter spend over trailing windows, for the cost reports (daatan#2269).

usage: openrouter-usage.py KEY_JSON LEDGER [--record] [--now ISO8601] NAME=DAYS...

KEY_JSON is the body of GET https://openrouter.ai/api/v1/key. Its usage_daily /
usage_weekly / usage_monthly fields are period-to-date (current UTC day, week from
Monday, month), so a report that runs just after a reset sees a few hours of spend.
`usage` is the key's all-time total, so spend over a window is the difference
between two readings of it. LEDGER is a JSON history of those readings; only the
daily report passes --record, which appends the current reading and prunes.

Prints GITHUB_OUTPUT lines: one `NAME=<text>` per window, `remaining=<text>`, and
`recorded=true|false`. The texts go into a Telegram HTML message sent as a form
field, so they never contain < > & + or %.
"""

import argparse
import datetime as dt
import json
import math
import re

KEEP_DAYS = 40


def fmt_time(t):
    return dt.datetime.fromtimestamp(t, dt.timezone.utc).strftime('%Y-%m-%d %H:%M UTC')


def fmt_span(seconds):
    hours = seconds / 3600
    return f'{hours:.1f} h' if hours < 48 else f'{hours / 24:.1f} days'


def safe(text):
    return re.sub(r'[<>&+%\n]', ' ', text)[:160]


def read_key(path):
    try:
        body = json.load(open(path))
    except (OSError, ValueError):
        return None, None, 'unreadable response from OpenRouter'
    if not isinstance(body, dict):
        return None, None, 'unexpected response from OpenRouter'
    if 'error' in body:
        err = body['error']
        msg = err.get('message', 'unknown') if isinstance(err, dict) else str(err)
        return None, None, safe(str(msg))
    data = body.get('data') or {}
    usage = data.get('usage')
    if isinstance(usage, bool) or not isinstance(usage, (int, float)) or not math.isfinite(usage):
        return None, None, 'response has no usage figure'
    return float(usage), data.get('limit_remaining'), None


def load_ledger(path):
    try:
        readings = json.load(open(path))['readings']
        return sorted(({'t': int(r['t']), 'usage': float(r['usage'])} for r in readings), key=lambda r: r['t'])
    except (OSError, ValueError, KeyError, TypeError):
        return []


def window_text(readings, usage, now, days):
    target = days * 86400
    older = [r for r in readings if now - r['t'] >= target / 2]
    if not older:
        if not readings:
            return 'n/a: no earlier reading yet (the daily cost report keeps the history)'
        return f'n/a: history starts {fmt_time(readings[0]["t"])}, too short for {days:g} days'
    base = min(older, key=lambda r: abs(now - r['t'] - target))
    spend = usage - base['usage']
    return f'${spend:,.2f} over the last {fmt_span(now - base["t"])} (since {fmt_time(base["t"])})'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('key_json')
    ap.add_argument('ledger')
    ap.add_argument('windows', nargs='+', metavar='NAME=DAYS')
    ap.add_argument('--record', action='store_true')
    ap.add_argument('--now')
    args = ap.parse_args()

    now_dt = dt.datetime.fromisoformat(args.now) if args.now else dt.datetime.now(dt.timezone.utc)
    now = int(now_dt.timestamp())
    windows = [(name, float(days)) for name, days in (w.split('=', 1) for w in args.windows)]

    usage, remaining, error = read_key(args.key_json)
    if error:
        for name, _ in windows:
            print(f'{name}=ERROR: {error}')
        print('remaining=ERROR')
        print('recorded=false')
        return

    readings = [r for r in load_ledger(args.ledger) if r['t'] < now]
    reset = any(r['usage'] > usage for r in readings)
    if reset:
        readings = []
    for name, days in windows:
        if reset:
            print(f'{name}=n/a: usage counter went down (new key?), history restarted')
        else:
            print(f'{name}={window_text(readings, usage, now, days)}')
    print(f'remaining=${remaining:,.2f}' if isinstance(remaining, (int, float)) else 'remaining=no limit set')

    if args.record:
        kept = [r for r in readings if now - r['t'] <= KEEP_DAYS * 86400]
        with open(args.ledger, 'w') as f:
            json.dump({'readings': kept + [{'t': now, 'usage': usage}]}, f)
    print(f'recorded={"true" if args.record else "false"}')


if __name__ == '__main__':
    main()
