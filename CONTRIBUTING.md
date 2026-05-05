# Contributing to Obsidian P2P Sync

Thank you for your interest in contributing! This project aims to bring robust, decentralized sync to Obsidian.

## Code of Conduct
Please be respectful and professional in all interactions.

## How to Contribute

### Reporting Bugs
- Use the GitHub Issue tracker.
- Provide a clear description, reproduction steps, and Obsidian/Plugin version.

### Suggesting Features
- Open a GitHub Issue with the "enhancement" label.
- Describe the use case and proposed implementation.

### Pull Requests
1. Fork the repository.
2. Create a new branch for your feature or fix.
3. **Write tests** for your changes.
4. Ensure `npm test` and `npm run lint` pass.
5. Submit a PR with a descriptive summary.

## Development Standards
- **TypeScript**: Use strict typing. Avoid `any`.
- **Logging**: Use the internal `logger`. No `console.log`.
- **CRDT Safety**: Always guard Loro node children.
- **TDD**: We prefer a test-first approach for new features.

## License
By contributing, you agree that your contributions will be licensed under the **GNU GPL-3.0-or-later** license.
