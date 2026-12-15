"""Every log line of one call between two times (seconds). usage: window.py <room> <from> <to> [width]"""
import json, sys
room, a, b = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
w = int(sys.argv[4]) if len(sys.argv) > 4 else 260
for l in open(f'data/logs/{room}.jsonl'):
    e = json.loads(l)
    if a <= e.get('ms', 0) / 1000 <= b and e.get('ev') not in ('metrics', 'media_board', 'collage'):
        print(f"{e['ms']/1000:7.2f}", e['ev'], json.dumps({k: v for k, v in e.items() if k not in ('t', 'ms', 'pid', 'ev', 'room')})[:w])
