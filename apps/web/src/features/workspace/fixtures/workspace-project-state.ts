import type { WorkspaceProjectPrompt } from '../workspace-add-state-machine'

export const workspaceProjectPromptFixtures = {
  sameProject: {
    kind: 'existing-project',
    path: '/home/wibus/src/cradle-app',
    originUrl: 'git@github.com:wibus-wee/cradle-app.git',
    workspaces: [
      {
        id: 'local-cradle',
        name: 'cradle-app',
        locator: { nodeId: 'local', path: '/Users/wibus/Code/cradle-app' },
        gitIdentity: { originUrl: 'https://github.com/wibus-wee/cradle-app' },
        identifier: 'CRA',
        availability: 'available',
        multiFolder: false,
        pinned: 0,
        createdAt: 0,
        updatedAt: 0,
      },
      {
        id: 'remote-cradle',
        name: 'cradle-app',
        locator: { nodeId: 'macbook-pro', path: '/Users/wibus/Projects/cradle-app' },
        gitIdentity: { originUrl: 'git@github.com:wibus-wee/cradle-app.git' },
        identifier: 'CRA-REMOTE',
        availability: 'remote',
        multiFolder: false,
        pinned: 0,
        createdAt: 0,
        updatedAt: 0,
      },
    ],
  },
  alreadyMounted: {
    kind: 'already-mounted',
    path: '/Users/wibus/Code/cradle-app',
    workspaceId: 'local-cradle',
  },
} satisfies Record<string, WorkspaceProjectPrompt>
