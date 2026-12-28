# JSONL object filter (Node 22)

Keeps only lines that parse as a single JSON value whose top level is an
object; passing lines are written byte-for-byte unchanged, each followed
by a newline. Standard library only, no network.

Run: `node main.ts <path-to-jsonl-file>`
