## Description

Demo app for the Stripe Embedded Components Onramp Web SDK.

The app uses the consolidated backend in `../backend`.

## Development

Set up the backend first:

```sh
cd ../backend
cp .env.example .env
npm ci
```

Then install and run the web app from this directory:

```sh
npm ci
npm run dev
```

`npm run dev` starts the backend on `http://localhost:3001` and the React app on
`http://localhost:5173`. To use a deployed backend instead, set
`VITE_BACKEND_URL` in `.env` and run `npm start`.

In the US test-mode wizard, choose **Network Token** in Payment to try a Visa
or Mastercard network token. The integrating merchant needs access to external
network token PaymentMethod creation and Onramp tokenized-card checkout. Use
test details only: the demo backend supplies a fixed test cryptogram and sends
ECI `05` for Visa. Mastercard checkout omits ECI.
