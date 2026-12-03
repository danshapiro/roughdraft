# Roughdraft Agent Setup

You are setting yourself up to use Roughdraft, a local Markdown review tool.

Roughdraft lets you open one named Markdown file from disk in a local browser editor so the user can read, edit, comment, and suggest changes. It edits one Markdown document at a time, with optional before/after comparison and saved feedback. Choose a filename and create the file before opening a new document from the CLI.

Roughdraft uses **CommonMark with GitHub Flavored Markdown (GFM)** extensions (tables, task lists, strikethrough, fenced code blocks, and autolinks), plus **YAML frontmatter** (`---`), **endnotes** (`[^name]` references with `[^name]: definition`), and **Roughdraft Flavored Markdown (CriticMarkup)** for inline review annotations. Always put a blank line between prose paragraphs—a single newline stays in the same paragraph (use two trailing spaces or a trailing `\` only for an explicit line break inside a paragraph).

## Check Installation

Check whether Roughdraft is available:

```bash
roughdraft help
```

If Roughdraft is missing and the user has asked you to install it, install it with:

```bash
npm i -g roughdraft
```

If the user did not explicitly ask you to install software, ask before installing a global npm package.

## First, Open a Test Document

Create a short example document and open it for the user so they can confirm the full review loop works:

```bash
example_file="$HOME/roughdraft-example.md"
curl -fsSL https://roughdraft.md/example.md -o "$example_file"
roughdraft edit "$example_file" --title "Try editing and commenting in Roughdraft" --autosave "$example_file" --json
```

If `curl` is unavailable, create a short Markdown file yourself with a heading, one or two sentences, and an invitation for the user to leave a comment or question.

The command returns the review URL and ID immediately. Give the user the URL and invite them to edit, comment, or suggest changes, then tell you in chat when ready. Keep the complete returned URL unchanged and retrieve the latest feedback:

```bash
roughdraft comparison "FULL_REVIEW_URL" --read --json
```

Read its saved `draft`, `reviewComments`, decisions, save status, and any `recoveredReviews`. Also read the selected autosave file from disk before making separately authorized changes. Use an explicit `--autosave` path to write the document there, or `--autosave none` to keep edits and feedback in the saved review. Comments and suggestions stay in the review while autosave writes the selected document text.

If an integration has already supplied a server, use `--server URL`; a preferred `--port` does not bind an existing destination. Ordinary reviews return immediately and continue when the user returns to chat. Reserve `roughdraft comparison "FULL_REVIEW_URL" --watch` for integrations that explicitly require a Send feedback button and a blocking result.

## Update Your Persistent Instructions

Add Roughdraft guidance to the persistent instruction file this agent will actually load. Prefer global or user-level instructions, because Roughdraft is a cross-project workflow.

First inspect the user's existing setup. Do not create a new instruction file when an appropriate one already exists.

Common current locations:

```text
OpenAI Codex:        ${CODEX_HOME:-$HOME/.codex}/AGENTS.md
Claude Code:         $HOME/.claude/CLAUDE.md
Gemini CLI:          $HOME/.gemini/GEMINI.md
opencode:            ${XDG_CONFIG_HOME:-$HOME/.config}/opencode/AGENTS.md
Cursor:              Cursor Settings > Rules for global user rules; project AGENTS.md or .cursor/rules/*
VS Code Copilot:     GitHub/VS Code settings for personal instructions; project .github/copilot-instructions.md, .github/instructions/*.instructions.md, or AGENTS.md
```

Check for existing files before editing:

```bash
find \
  "${CODEX_HOME:-$HOME/.codex}" \
  "$HOME/.claude" \
  "$HOME/.gemini" \
  "${XDG_CONFIG_HOME:-$HOME/.config}/opencode" \
  "$PWD" \
  -maxdepth 3 \
  \( -name "AGENTS.md" -o -name "CLAUDE.md" -o -name "GEMINI.md" -o -name "copilot-instructions.md" -o -name "*.instructions.md" \) \
  2>/dev/null
```

If one or more files exist, choose the one for the current agent and merge in any missing Roughdraft guidance. If the current agent cannot determine which file it loads, use its built-in memory or settings command when available, such as Claude Code's `/memory`.

If no persistent instruction file exists and the user has not specified a tool, create a portable canonical file at `${XDG_CONFIG_HOME:-$HOME/.config}/agents/AGENTS.md`, then connect vendor-specific global files to it. Do not overwrite existing files.

```bash
canonical_agents_file="${XDG_CONFIG_HOME:-$HOME/.config}/agents/AGENTS.md"
mkdir -p "$(dirname "$canonical_agents_file")"
touch "$canonical_agents_file"

mkdir -p "${CODEX_HOME:-$HOME/.codex}"
[ -e "${CODEX_HOME:-$HOME/.codex}/AGENTS.md" ] || [ -L "${CODEX_HOME:-$HOME/.codex}/AGENTS.md" ] || ln -s "$canonical_agents_file" "${CODEX_HOME:-$HOME/.codex}/AGENTS.md"

mkdir -p "${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
[ -e "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/AGENTS.md" ] || [ -L "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/AGENTS.md" ] || ln -s "$canonical_agents_file" "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/AGENTS.md"

mkdir -p "$HOME/.gemini"
[ -e "$HOME/.gemini/GEMINI.md" ] || [ -L "$HOME/.gemini/GEMINI.md" ] || ln -s "$canonical_agents_file" "$HOME/.gemini/GEMINI.md"

mkdir -p "$HOME/.claude"
[ -e "$HOME/.claude/CLAUDE.md" ] || [ -L "$HOME/.claude/CLAUDE.md" ] || printf "@%s\n" "$canonical_agents_file" > "$HOME/.claude/CLAUDE.md"
```

Use imports or symlinks only when the target agent supports normal Markdown files at that path. For UI-only settings such as Cursor User Rules or GitHub Copilot personal instructions, tell the user what text to add rather than editing an unknown file.

The canonical Roughdraft instruction block is hosted at https://roughdraft.md/prompt.md. After you identify or create the right instruction file, prefer appending or merging that exact block:

```bash
agent_instructions_file="/absolute/path/to/AGENTS.md"
printf "\n\n" >> "$agent_instructions_file"
curl -fsSL https://roughdraft.md/prompt.md >> "$agent_instructions_file"
```

If the instruction file already has Roughdraft guidance, merge in any missing guidance from https://roughdraft.md/prompt.md instead of duplicating the section.

If you cannot use `curl`, read https://roughdraft.md/prompt.md with an available web tool and merge its guidance into the selected instruction file. Always include the named file, human-readable title, explicit autosave path or `none`, command that returns immediately, and feedback retrieval by the complete review URL. Reserve modern `--watch` for integrations that explicitly request a button handoff.

After updating your instructions, briefly tell the user which file you changed.

## Roughdraft-flavored CriticMarkup Reference

Roughdraft reads and preserves CriticMarkup feedback already stored in Markdown files. The unified editor keeps comments, suggestions, and decisions in its saved review; its autosave file contains the selected document text. Read saved editor feedback with `roughdraft comparison "FULL_REVIEW_URL" --read --json`, and preserve any inline feedback that also exists in the source file.

For exact syntax, metadata, and round-trip behavior, read the official Roughdraft Flavored Markdown spec at https://roughdraft.md/spec/roughdraft-flavored-markdown.md. The review-index JSON Schema is available at https://roughdraft.md/spec/roughdraft-flavored-markdown.schema.json.

Base markers:

```text
Comment: `{>>comment<<}`
Insertion: `{++new text++}`
Deletion: `{--old text--}`
Substitution: `{~~old~>new~~}`
Highlight: `{==text==}`
```

When adding review feedback, prefer the extended Roughdraft format so comments and suggested changes keep ids, authors, timestamps, and thread relationships.

Roughdraft extensions:

```markdown
{==selected text==}{>>Comment text<<}{#c1}
{++new text++}{#s1}
{--old text--}{#s2}
{~~old text~>new text~~}{#s3}

---
comments:
  c1:
    by: user
    at: "2026-04-28T12:00:00.000Z"
  c2:
    body: I can make that edit.
    by: AI
    at: "2026-04-28T12:05:00.000Z"
    re: c1
  c3:
    body: Use the customer example here.
    by: user
    at: "2026-04-28T12:13:00.000Z"
    re: s1
suggestions:
  s1:
    by: AI
    at: "2026-04-28T12:10:00.000Z"
  s2:
    by: user
    at: "2026-04-28T12:11:00.000Z"
  s3:
    by: AI
    at: "2026-04-28T12:12:00.000Z"
```

Metadata is written in final YAML endmatter:

```text
id  Stable document-local id for a comment or suggested change
by  Author or agent label
at  ISO timestamp
re  Parent comment or suggestion id for replies
```

CriticMarkup inside fenced code blocks is literal example text. Do not treat it as review feedback.

User comments may appear inline in the Markdown file. Suggested insertions, deletions, and substitutions should be interpreted as review feedback unless the user asks you to accept them directly.

Use `roughdraft help criticmarkup` for local syntax examples.
