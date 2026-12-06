// Makes one request through a pooled HttpClient and returns without closing
// it, leaving the connection idle in the pool. The process must still exit.
import { HttpClient } from 'fino:net/http/client';
import { argv } from 'fino:process';

const [url, protocol] = [argv.at(-2)!, argv.at(-1)! as 'http/1.1' | 'h2'];
const client = new HttpClient({ protocols: [protocol], tls: { rejectUnauthorized: false } });
const response = await client.request(url);
console.log(`${response.status} ${await response.text()} ${response.protocol}`);
