import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  // .worktrees/ holds the v-initial checkout; its tests run with --root pointing at it, never from here.
  test: { fileParallelism: false, testTimeout: 20000, hookTimeout: 20000, exclude: [...configDefaults.exclude, '.worktrees/**'] },
});
