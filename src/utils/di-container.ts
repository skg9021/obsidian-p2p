export type Token<T> = string | symbol | { new (...args: any[]): T } | Function;

export class Container {
    private registry = new Map<Token<any>, (c: Container) => any>();
    private singletons = new Map<Token<any>, any>();

    /**
     * Register a pre-existing value or instance.
     */
    public registerValue<T>(token: Token<T>, value: T): void {
        this.singletons.set(token, value);
    }

    /**
     * Register a factory function that creates an instance.
     */
    public registerFactory<T>(token: Token<T>, factory: (c: Container) => T): void {
        this.registry.set(token, factory);
    }

    /**
     * Resolve a dependency by its token.
     * Caches instances as singletons upon first resolution.
     */
    public resolve<T>(token: Token<T>): T {
        if (this.singletons.has(token)) {
            return this.singletons.get(token) as T;
        }

        if (this.registry.has(token)) {
            const factory = this.registry.get(token)!;
            const instance = factory(this);
            this.singletons.set(token, instance);
            return instance as T;
        }

        const tokenName = typeof token === 'function' ? token.name : String(token);
        throw new Error(`[DI] Dependency not found for token: ${tokenName}`);
    }

    /**
     * Resolve all registered factories so they become singletons,
     * and return all singletons (useful for calling lifecycle hooks).
     */
    public getInstances(): any[] {
        for (const [token, factory] of this.registry.entries()) {
            if (!this.singletons.has(token)) {
                this.singletons.set(token, factory(this));
            }
        }
        return Array.from(this.singletons.values());
    }

    public clear(): void {
        this.registry.clear();
        this.singletons.clear();
    }
}
