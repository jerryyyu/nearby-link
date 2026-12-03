// Imports the built package's entry points the way a Node ESM consumer
// does, by the package's own name (so through its "exports" map), and fails
// if either does not load. Run after `npm run build`.
const entries = ["capacitor-nearby-link", "capacitor-nearby-link/testing"];
let failed = 0;
for (const entry of entries) {
  try {
    const mod = await import(entry);
    console.log(`ok ${entry} (${Object.keys(mod).length} exports)`);
  } catch (e) {
    failed += 1;
    console.error(`FAIL ${entry}: ${e && e.code ? e.code : ""} ${e && e.message ? e.message : e}`);
  }
}
process.exit(failed ? 1 : 0);
