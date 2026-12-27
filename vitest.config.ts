import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'node',
          environment: 'node',
          include: ['src/**/*.test.ts'],
          // The second-slot load flake (dev-server, phantom-utilities, open,
          // seal by name) is the 5s default overrunning under full-suite load.
          testTimeout: 15_000,
          // Keeps every sweep off the real ~/.paseo and ~/.codex on the developer's machine.
          env: {
            AGENT_LENS_PASEO_DIR: '/nonexistent/agent-lens-paseo',
            AGENT_LENS_CODEX_DIR: '/nonexistent/agent-lens-codex',
          },
        },
      },
      './ui/vitest.config.ts',
    ],
    coverage: {
      reportsDirectory: 'coverage',
    },
  },
});
