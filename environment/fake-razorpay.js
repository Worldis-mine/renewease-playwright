// Stands in for Razorpay's "create order" API: returns a new order id for every request.
const https = require('https');
const fs = require('fs');
const { randomUUID } = require('crypto');

https
  .createServer({ pfx: fs.readFileSync('/certs/server.p12'), passphrase: 'changeit' }, (req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const isOrder = req.method === 'POST' && req.url === '/v1/orders';
      res.writeHead(isOrder ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          isOrder
            ? { ...JSON.parse(body), id: `order_${randomUUID().replaceAll('-', '').slice(0, 14)}`, status: 'created' }
            : { error: 'not found' }
        )
      );
    });
  })
  .listen(443, () => console.log('fake Razorpay is ready'));
