FROM node:22-slim
RUN apt-get update && apt-get install -y ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY server/ ./server/
COPY public/ ./public/
RUN mkdir -p /app/videos
ENV PORT=8080
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "server/index.js"]
