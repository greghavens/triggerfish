---
name: route-map
version: 1.0.0
description: Extract a route map from JavaScript chunks already present in the workspace.
classification_ceiling: RESTRICTED
requires_tools:
  - run_command
  - write_file
---

# Extract a local route map

Use `write_file` to save the Python block below as `extract_route_map.py` in a fresh workspace subdirectory. Then use `run_command` with that directory as its working directory to run `python3 extract_route_map.py JSDIR OUTDIR`. Supply the two directory names as shell-quoted arguments, resolved from the chosen working directory.

On success, the program writes `OUTDIR/route_map.json` and prints the selected chunk and route count. Exit status 1 indicates missing arguments or no matching routes. The source directory is part of a Python glob, so glob metacharacters in its name have their normal Python meaning. Chunks are considered in filesystem enumeration order. Compare the result as data.

```python
#!/usr/bin/env python3
"""Extract the largest route map from local JavaScript chunks."""

import glob
import json
import os
import re
import sys


# Start each candidate at its ASCII token boundary, avoiding repeated scans of
# long uppercase runs. Leading digits precede the key and are never captured.
ENTRY = re.compile(r'(?<![A-Z0-9_])[0-9]*([A-Z_][A-Z0-9_]*):\{name:"([^"]*)",link:"([^"]+)"')


def main(arguments):
    if len(arguments) < 2:
        print("usage: extract_route_map.py <JSDIR> <OUTDIR>")
        return 1

    source, destination = arguments[:2]
    os.makedirs(destination, exist_ok=True)
    routes = {}
    selected = None
    for chunk in glob.glob(os.path.join(source, "*.js")):
        try:
            with open(chunk, encoding="utf-8", errors="ignore") as stream:
                source_text = stream.read()
        except Exception:
            continue

        matches = ENTRY.findall(source_text)
        # Compare the raw match count with the current map's unique key count.
        if len(matches) > len(routes):
            routes = {key: {"name": name, "link": link} for key, name, link in matches}
            selected = os.path.basename(chunk)

    if not routes:
        print("[!] no routeMap pattern found — widen regex or grep manually")
        return 1

    output = os.path.join(destination, "route_map.json")
    with open(output, "w", encoding="utf-8") as stream:
        json.dump(routes, stream, ensure_ascii=False, indent=2)
    print(f"[+] {len(routes)} routes from {selected} -> {output}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
```
