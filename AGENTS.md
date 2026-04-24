## Rules
When adding logs, do not add logs via console.log, use the logger instance.

## Deployment
When asked to deploy the plugin to a specific vault path:
1. Create the plugin directory: `mkdir -p "<vault_path>/.obsidian/plugins/obsidian-plugin-p2p"`
2. Copy the build artifacts: `cp main.js manifest.json styles.css "<vault_path>/.obsidian/plugins/obsidian-plugin-p2p/"`