FROM node:20-alpine

# Installiamo dipendenze per cloudscraper/python se necessario
RUN apk add --no-cache python3 make g++ 

WORKDIR /app
COPY package.json .
RUN npm install
COPY . .

CMD ["npm", "start"]
