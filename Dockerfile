FROM node:18-alpine
WORKDIR /app
COPY package.json server.js index.html ./
ENV PORT=8080
EXPOSE 8080
CMD ["npm", "start"]
