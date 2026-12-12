import { createInterface } from 'node:readline';
import { startIntegrationDemo, DEMO_DEVICES, DEMO_TABLET, DEMO_TV, DEMO_LAPTOP } from './demo-integration.ts';

// `npm run demo:integration`: the parent UI with the router-scope flow against a FICTIONAL router. Loopback only, state is temporary.
const demo = await startIntegrationDemo().catch(error => { process.stderr.write(`demo_start_failed ${(error as Error).message}\n`); process.exit(1); });
const hostname = (mac: string) => DEMO_DEVICES.find(d => d.mac === mac)!.hostname;
const lines = [
    `Fictional router demo (no real router, nothing leaves this machine): ${demo.origin}`,
    `One-use enrollment token for the demo parent: ${demo.token()}`,
    '',
    'Try: Kids tab > Add device to Alex, then use one of these fictional Wi-Fi addresses:',
    `  ${DEMO_TABLET}  ${hostname(DEMO_TABLET)}   on the network: the router allows it, then you add it again`,
    `  ${DEMO_TV}  ${hostname(DEMO_TV)}  NOT on the network: the router says no, and says why`,
    `  ${DEMO_LAPTOP}  ${hostname(DEMO_LAPTOP)}    protected: refused before the router is asked`,
    '',
    'Commands here: on <address> | off <address> | scope | token | quit.  "on" puts the TV on the fictional network, then add it again.',
];
process.stdout.write(lines.join('\n') + '\n');
let stopping = false;
async function stop() { if (stopping) return; stopping = true; await demo.stop(); process.exit(0); }
process.on('SIGINT', stop); process.on('SIGTERM', stop);
createInterface({input: process.stdin}).on('line', line => {
    const [command, mac] = line.trim().split(/\s+/);
    if (command === 'on' || command === 'off') process.stdout.write(mac && demo.router.setSeen(mac.toLowerCase(), command === 'on') ? `${mac}: now ${command === 'on' ? 'on' : 'off'} the fictional network\n` : 'unknown demo address\n');
    else if (command === 'scope') for (const d of demo.router.devices()) process.stdout.write(`${d.mac}  ${d.hostname.padEnd(16)} network:${d.onNetwork ? 'yes' : 'no '} router-scope:${d.inScope ? 'yes' : 'no'}\n`);
    else if (command === 'token') process.stdout.write(`${demo.token()}\n`);
    else if (command === 'quit' || command === 'exit') void stop();
    else if (command) process.stdout.write('commands: on <address> | off <address> | scope | token | quit\n');
}).on('close', () => { /* stdin closed (no terminal): keep serving until a signal */ });
