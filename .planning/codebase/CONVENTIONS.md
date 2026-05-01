# Coding Conventions

## Language Standards
- **TypeScript**: Strict typing is encouraged for all service interfaces and data models.
- **ESNext**: Modern JavaScript features (async/await, destructuring, optional chaining).

## Naming Conventions
- **Files**: kebab-case for most files (e.g., `doc-repository.service.ts`).
- **Classes**: PascalCase (e.g., `SyncOrchestrator`).
- **Methods/Variables**: camelCase (e.g., `broadcastNoteUpdate`).
- **Interfaces**: Prefixed with `I` (e.g., `IDocRepository`).

## Service Patterns
- **Interfaces**: Core services are defined by interfaces in `src/services/interfaces.ts` to allow for easy mocking and decoupled testing.
- **Dependency Injection**: Services are typically instantiated in the `Bootstrapper` and passed into consumers via constructors.
- **Logging**: Use the centralized `logger` service (based on Pino) rather than `console.log`.

## Error Handling
- Use structured logging for errors: `logger.error('Message', error)`.
- Defensive programming in sync paths: always guard against undefined states and race conditions during boot.

---
*Last updated: 2026-04-22*
