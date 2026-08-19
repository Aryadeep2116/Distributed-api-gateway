// just a stand-in "real" backend so I could actually test the gateway
// against something. not meant to be anything fancy.

const express = require('express');

const PORT = process.env.PORT || 4001;
const INSTANCE_ID = process.env.INSTANCE_ID || `backend-${PORT}`;

const app = express();

app.get('/', (req, res) => {
  res.json({
    message: 'Hello from backend',
    instance: INSTANCE_ID,
    timestamp: new Date().toISOString(),
  });
});

app.get('/health', (req, res) => res.json({ status: 'ok', instance: INSTANCE_ID }));

app.listen(PORT, () => {
  console.log(`${INSTANCE_ID} up on :${PORT}`);
});
