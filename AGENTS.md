
## Strategy reference
For questions about chart P&L, Target Mode, lot sizing or manual exits, read [STRATEGY_REFERENCE.md](STRATEGY_REFERENCE.md) first. Verify relevant details against the current code and update the reference when changing those rules.

## Deployment preference
Always use absolute Windows source paths in every SCP command, even after cd E:\tradinghelp. Give each upload its own PowerShell code block. Follow these examples for the applicable files, adapting filenames to the changes.

    scp E:\tradinghelp\strategies\ch.js root@91.98.229.188:~/tradinghelp/strategies/
    scp E:\tradinghelp\server.js root@91.98.229.188:~/tradinghelp/
    scp E:\tradinghelp\src\pages\Analysis.jsx root@91.98.229.188:~/tradinghelp/src/pages/
    scp -r E:\tradinghelp\dist root@91.98.229.188:~/tradinghelp/
    ssh root@91.98.229.188

When asked for commands to push to the server, immediately give concise copyable Windows PowerShell SCP commands from E:\tradinghelp to root@91.98.229.188:~/tradinghelp/ preserving subdirectories, then SSH and Ubuntu commands. Use separate blocks like the user's examples. Tailor uploads to changed files. For frontend changes build locally with npm run build and upload dist recursively. On Ubuntu cd ~/tradinghelp, check changed JS with node --check, run relevant tests, restart pm2 tradinghelp on success and show pm2 logs tradinghelp --lines 30. Prefer this over Git deployment. A request for commands alone does not authorize execution.
