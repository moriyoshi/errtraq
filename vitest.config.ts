import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["development"] },
  test: {
    exclude: [
      ...configDefaults.exclude,
      "**/.agents-workspace/**",
      // `.claude/worktrees` links into `.agents-workspace/worktrees`; agent worktrees are not this checkout.
      "**/.claude/**",
      "**/.pnpm-store/**",
    ],
  },
});
