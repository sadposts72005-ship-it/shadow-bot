FROM node:20-bullseye-slim

# Install ffmpeg and git for audio/TTS and dependencies
RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg git && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --production

COPY . .

# Default port for Hugging Face Spaces is 7860
ENV PORT=7860
EXPOSE 7860 3000

CMD ["node", "index.js"]
