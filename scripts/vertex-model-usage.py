#!/usr/bin/env python3
"""Which models were called on Vertex AI, this week against last (Daatan/platform#75).

usage: vertex-model-usage.py LABEL THIS_WEEK_JSON LAST_WEEK_JSON [LABEL THIS LAST ...]

Each JSON file is a Cloud Monitoring `timeSeries.list` response for the metric
aiplatform.googleapis.com/publisher/online_serving/model_invocation_count, summed per
`resource.label.model_user_id` with an alignment period of a day or less: over a longer period the
API also counts calls from before the window. One LABEL per Google Cloud project.

Prints GITHUB_OUTPUT lines: `vertex_lines` (one line per model, grouped by LABEL),
`vertex_flags` (models that are new, gone, or moved more than 50%) and `vertex_flag_count`.

Exits 1 when a response is unreadable, carries an API error, is only one page of several, has a
point longer than a day, or when a project shows no call at all this week. An empty inventory must
not look like a quiet week.
"""

import json
import sys
from datetime import datetime, timedelta

SWING_PCT = 50
# Below this in both weeks a swing is a few manual calls, not a workload.
MIN_CALLS = 20


class BadResponse(Exception):
    pass


def longer_than_a_day(point):
    start, end = (datetime.fromisoformat(point['interval'][k].replace('Z', '+00:00')) for k in ('startTime', 'endTime'))
    return end - start > timedelta(days=1)


def read_counts(path):
    try:
        with open(path, encoding='utf-8') as f:
            body = json.load(f)
    except (OSError, ValueError) as err:
        raise BadResponse(f'unreadable response ({type(err).__name__})') from err
    if not isinstance(body, dict):
        raise BadResponse('unexpected response')
    if 'error' in body:
        err = body['error']
        code = err.get('status') or err.get('code') if isinstance(err, dict) else err
        raise BadResponse(f'Cloud Monitoring answered {code}')
    if body.get('nextPageToken'):
        raise BadResponse('more than one page of series')
    counts = {}
    for series in body.get('timeSeries', []):
        model = series['resource']['labels'].get('model_user_id') or 'unknown'
        for point in series['points']:
            if longer_than_a_day(point):
                raise BadResponse('points longer than a day, which overcount')
            value = point['value']
            calls = value.get('int64Value', value.get('doubleValue', 0))
            counts[model] = counts.get(model, 0) + int(float(calls))
    return counts


def compare(this_week, last_week):
    """Yields (model, calls this week, marker for the line, text for the flag list)."""
    for model in sorted(set(this_week) | set(last_week)):
        now, before = this_week.get(model, 0), last_week.get(model, 0)
        if max(now, before) < MIN_CALLS:
            yield model, now, '', ''
        elif before == 0:
            yield model, now, ' ⚠️ new', f'newly active ({now} calls)'
        elif now == 0:
            yield model, now, ' ⚠️ gone', f'no calls ({before} last week)'
        else:
            pct = (now - before) / before * 100
            if abs(pct) <= SWING_PCT:
                yield model, now, '', ''
                continue
            # No + or - sign: the message is posted as a form field, where + reads as a space.
            move = f'{"📈" if pct > 0 else "📉"} {abs(pct):.0f}%'
            yield model, now, f' {move}', f'{move} vs last week ({before}→{now})'


def output(name, lines):
    print(f'{name}<<VERTEXEOF')
    for line in lines:
        print(line)
    print('VERTEXEOF')


def main(argv):
    if not argv or len(argv) % 3:
        sys.exit(__doc__)
    lines, flags = [], []
    for i in range(0, len(argv), 3):
        label, this_path, last_path = argv[i:i + 3]
        try:
            this_week, last_week = read_counts(this_path), read_counts(last_path)
        except BadResponse as err:
            sys.exit(f'{label}: {err}')
        if not sum(this_week.values()):
            sys.exit(f'{label}: no Vertex call in the last 7 days')
        lines.append(f'{label}:')
        for model, now, marker, flag in compare(this_week, last_week):
            if now or flag:
                lines.append(f'  {model}: {now} calls{marker}')
            if flag:
                flags.append(f'{model} ({label}): {flag}')
    output('vertex_lines', lines)
    output('vertex_flags', flags)
    print(f'vertex_flag_count={len(flags)}')


if __name__ == '__main__':
    main(sys.argv[1:])
