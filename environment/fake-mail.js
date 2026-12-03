// A small mail server that keeps every email in memory and never sends it on.
// Port 2525 receives email (SMTP). Port 8025 lists it as JSON: /?to=someone@e2e.test
const net = require('net');
const http = require('http');

const emails = [];

function readEmail(raw) {
  const [head, ...rest] = raw.split('\r\n\r\n');
  const headers = head.replace(/\r\n[ \t]+/g, ' ');
  const header = (name) => (headers.match(new RegExp(`^${name}: (.*)$`, 'im')) || [])[1] || '';
  let body = rest.join('\r\n\r\n');
  const encoding = header('Content-Transfer-Encoding').toLowerCase();
  if (encoding === 'base64') {
    body = Buffer.from(body, 'base64').toString('utf8');
  } else if (encoding === 'quoted-printable') {
    const bytes = body.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    body = Buffer.from(bytes, 'latin1').toString('utf8');
  }
  return { to: header('To'), subject: header('Subject'), body };
}

net
  .createServer((socket) => {
    let buffer = '';
    let receivingEmail = false;
    const reply = (line) => socket.write(`${line}\r\n`);
    socket.setEncoding('latin1');
    socket.on('error', () => {});
    reply('220 fake-mail');
    socket.on('data', (chunk) => {
      buffer += chunk;
      while (true) {
        const end = buffer.indexOf(receivingEmail ? '\r\n.\r\n' : '\r\n');
        if (end < 0) return;
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + (receivingEmail ? 5 : 2));
        if (receivingEmail) {
          emails.push(readEmail(text));
          receivingEmail = false;
          reply('250 OK');
        } else if (/^DATA/i.test(text)) {
          receivingEmail = true;
          reply('354 Go ahead');
        } else if (/^QUIT/i.test(text)) {
          reply('221 Bye');
          socket.end();
        } else {
          reply('250 OK');
        }
      }
    });
  })
  .listen(2525);

http
  .createServer((req, res) => {
    const to = new URL(req.url, 'http://localhost').searchParams.get('to');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(emails.filter((email) => email.to === to)));
  })
  .listen(8025, () => console.log('fake mail server is ready'));
