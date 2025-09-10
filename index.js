const express = require('express');
const fetch = require('node-fetch');
const turf = require('@turf/turf');

const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => {
  res.send('Hello from Express with Turf and node-fetch!');
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
