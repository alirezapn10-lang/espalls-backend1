# Espalls Backend

## Simple deposit (no hard memo)
1. User pastes their TON address once (Link wallet)
2. User sends TON from that same wallet to treasury
3. User taps "I sent — Credit me"
4. Backend matches incoming TX by sender address → credits balance

Optional comment on transfer: ESPALLS (not required)

## Run
cp .env.example .env
npm install
npm start

Env:
- ADMIN_SECRET
- TREASURY_ADDRESS
- TONAPI_KEY (optional)
- TREASURY_MNEMONIC (optional, auto withdraw later)
