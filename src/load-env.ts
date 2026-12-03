// Loads .env into process.env when present, before anything reads configuration. Imported
// first by the entry points; values already set in the environment win.
try {
  process.loadEnvFile();
} catch {
  // No .env file - configuration comes from the environment alone.
}
