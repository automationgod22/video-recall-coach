// Command line:
//   node src/server.js            the real app (data/recall.db, port 8791)
//   node src/server.js --demo     demo mode (data/demo.db, port 8792, simulated clock, demo adapter)
// Options: --open (open the browser), --fresh (demo only: start with an empty demo database),
//          --live (demo only: use the real LiteLLM model instead of the demo adapter), --port N

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(
    `Video Recall Coach needs Node.js 22.13 or newer (it uses the SQLite engine built into Node). ` +
      `This computer has Node ${process.versions.node}. Install the current LTS from https://nodejs.org and start again.`,
  );
  process.exit(1);
}

const { runCli } = await import('./cli.js');
await runCli(process.argv.slice(2));
