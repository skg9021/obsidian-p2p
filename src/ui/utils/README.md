# UI Utilities

## Overview
Shared Svelte action utilities for rendering Obsidian-native UI primitives inside Svelte components.

## Interface
- `[actions.ts:obsidianIcon]`: Exported Svelte `Action<HTMLElement, string | IconOptions>` accepting `(node, options)` where `options` is an `iconId` string or `{ iconId: string; size?: number }`, returning `{ update(newOptions: string | IconOptions): void }`.

## Invariants
- None

## Side Effects
- `[actions.ts:obsidianIcon]`: On mount and on every `update(newOptions)` call, mutates the DOM by clearing `node.innerHTML = ""`, invoking Obsidian's `setIcon(node, iconId)` to inject icon markup into `node`, and—when `size` is truthy and `node.querySelector("svg")` returns an element—setting the SVG element's `width` and `height` attributes via `setAttribute`.

## Verification
- Run: `npm test`
