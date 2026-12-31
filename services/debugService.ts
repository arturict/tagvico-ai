// Read-only answers of Paperless for the /debug routes.
import { currentConnection } from './paperlessConnection';
import { createPaperlessClient } from './paperlessHttp';

const get = async (path: string): Promise<unknown> => {
  const { url, token } = currentConnection();
  return (await createPaperlessClient(url, token, 30_000).get(path)).data;
};

export const getDocuments = () => get('/documents/');
export const getTags = () => get('/tags/');
export const getCorrespondents = () => get('/correspondents/');
