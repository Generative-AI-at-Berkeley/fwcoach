# Mock skill marketplace

A synthetic catalog for `MarketplaceCatalog` tests. Names, owners and
descriptions are made up.

The layout follows the public Claude Code plugin marketplace format, which
the Freshworks marketplace is Git-backed on: `.claude-plugin/marketplace.json`
lists the plugins, and each plugin folder has `.claude-plugin/plugin.json` and
`skills/<name>/SKILL.md`. Freshworks said they would share a representative
layout; if it differs, update this folder and the catalog parser together.
