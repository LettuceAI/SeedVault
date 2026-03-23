# SeedVault

SeedVault is a third-party SillyTavern extension for exporting and importing LettuceAI card formats.

Current support:

- `UEC` character export/import
- `USC` lorebook export/import
- `USC` system prompt export/import

Round-trip behavior:

- SillyTavern-specific fields are preserved in `extensions` metadata where possible
- character avatars are exported as embedded data URIs
- lorebook import/export preserves raw ST world-info data when it originated from SeedVault

Install by cloning this repo into SillyTavern's third-party extensions directory, then enable `SeedVault` in the Extensions panel.
