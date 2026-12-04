# BiteBuddy — Local Gemini version

This folder contains the homepage, a small Node.js server, and the menu/instructions used to ground Gemini's food suggestions.

## Set up your API key

1. Make a copy of `.env.example` in this folder and name the copy `.env`.
2. Open `.env` and replace `put_your_key_here` with your Gemini API key. Keep the key private; `.gitignore` excludes `.env` from Git.
3. Save the file. Do not put the key into `index.html` or share it in chat.

## Run the app

Use Node.js 18 or newer. In the VS Code terminal, make sure the current directory is this project folder, then run:

```sh
npm start
```

Open `http://localhost:3000` in your browser. Leave the terminal running while you use the app.

## Update the chatbot's knowledge

- `knowledge/restaurant-menu.json` contains the sample menu BiteBuddy can recommend from. Replace it with your real dishes, prices, dietary labels, and delivery estimates.
- `knowledge/bitebuddy-instructions.txt` defines its role, tone, recommendation rules, and limits.

This is prompt/context-based grounding, not model fine-tuning. The current restaurant and menu entries are examples, not live listings.
