// service to debug the paperless-ngx api routes
require('dotenv').config({ quiet: true });
const axios = require('axios');
const { PAPERLESS_ACCEPT } = require('./paperlessApi');
const paperless_api = process.env.PAPERLESS_API_URL;
const paperless_token = process.env.PAPERLESS_API_TOKEN;

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

const getDocuments = async () => {
    try {
        const response = await axios.get(`${paperless_api}/documents/`, {
            headers: {
          'Authorization': `Token ${paperless_token}`,
          Accept: PAPERLESS_ACCEPT,
          'Content-Type': 'application/json'
            }
        });
        return response.data;
    }
    catch (error) {
        console.error('Paperless validation error:', errorMessage(error));
        return JSON.stringify(error);
    }
}

const getTags = async () => {
    try {
        const response = await axios.get(`${paperless_api}/tags/`, {
            headers: {
          'Authorization': `Token ${paperless_token}`,
          Accept: PAPERLESS_ACCEPT,
          'Content-Type': 'application/json'
            }
        });
        return response.data;
    }
    catch (error) {
        console.error('Paperless validation error:', errorMessage(error));
        return JSON.stringify(error);
    }
}

const getCorrespondents = async () => {
    try {
        const response = await axios.get(`${paperless_api}/correspondents/`, {
            headers: {
          'Authorization': `Token ${paperless_token}`,
          Accept: PAPERLESS_ACCEPT,
          'Content-Type': 'application/json'
            }
        });
        return response.data;
    }
    catch (error) {
        console.error('Paperless validation error:', errorMessage(error));
        return JSON.stringify(error);
    }
}

module.exports = { getDocuments, getTags, getCorrespondents };
