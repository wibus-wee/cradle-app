# Desktop Download Center

Electron main owns desktop-scoped download execution and durable, redacted task state in this directory. `download-center-service.ts` queues ordinary artifacts through the shared `HttpArtifactDownloader`; `download-task-store.ts` persists only task views and resume metadata below Electron user data.

Factory reset cancels active desktop downloads, clears their in-memory and durable task state, and keeps the download center paused until the data reset completes.

The preload contract exposes list, get, cancel, and task-change events. It never exposes request URLs, headers, artifact paths, or retry inputs. Windows NSIS remains transported by `electron-updater`, whose external progress is projected into the same task lifecycle. macOS Sparkle updates do not use Download Center for update bytes.
