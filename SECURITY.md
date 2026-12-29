# Security Policy

## Supported Versions

Pi^n is an early-preview project. Security fixes target the latest `main` revision.

## Reporting Vulnerabilities

Please report security issues privately through [GitHub Security Advisories](https://github.com/zhexusun10/pi-n/security/advisories/new). Include the affected revision, impact, and reproduction steps. Avoid sharing credentials or private data.

## Security Considerations

**Open only trusted projects.** On Home, both Direct and the Compile Planner can start MCP servers from `.pi/mcp.json` before you send a message. These servers can run local code. Direct can also load project extensions that run local code and request model turns. Keep the local API private.

Compile’s **Auto Approve** is on by default. Even with it off, the Planner can execute commands and modify project files before approval. Rejecting a graph does not undo those changes. Private node workspaces do not isolate the Planner or provide a general security sandbox.

**Radius remote access** is off by default. Once enabled it reconnects on startup until explicitly disabled. Signing out suspends the connection but does not clear this preference. Switching accounts grants the new owner access and disconnects the previous owner. Enabling it grants the signed-in owner full workbench access through the Radius relay, including file and command execution. Trust the account, its signed-in devices and the relay with workbench content. Turn it off locally when finished. Closing a remote tab does not disable access or cancel work.

An [A2A listener](docs/a2a.md) is optional and separate from the workbench. Treat its bearer token like shell access: holders can use tools with the server user’s permissions.

Before running important work, read the [user safety guide](docs/user-guide.md#before-you-approve).