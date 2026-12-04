# Testing Anti-Patterns

**Testing mock behavior.** Asserting that a mock exists proves nothing about the product. Before asserting on a mock element, ask whether the test covers real behavior or just mock existence.

```typescript
// BAD: tests that the mock exists
expect(screen.getByTestId('sidebar-mock')).toBeInTheDocument();
// GOOD: test the real component, or don't mock it
expect(screen.getByRole('navigation')).toBeInTheDocument();
```

**Test-only methods in production.** A `destroy()` that only tests call looks like production API. Before adding a method to a production class, ask whether only tests use it; if so, put it in a test utility (`export async function cleanupSession(session: Session) { /* ... */ }`).

**Mocking without understanding.** Before mocking a method, know its side effects and whether the test depends on them. If it does, mock at a lower level: mock slow server startup (`vi.mock('MCPServerManager')`), not the catalog call that writes the config the test reads (`discoverAndCacheTools`).

**Incomplete mocks.** Mock the complete data structure as it exists in reality, not just the fields the immediate test uses. Partial mocks hide structural assumptions and fail silently when downstream code reads a field you left out. When mocks get this complex, consider an integration test instead.

**Tests as an afterthought.** Testing is part of implementation, not follow-up; work is not complete without tests.
