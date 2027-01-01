/**
 * How a request says for which Paperless connection it was made, and how every
 * answer about records says to which one they belong. Programs may send
 * `connection` in the JSON body instead.
 */
export const CONNECTION_HEADER = 'x-tagvico-connection';
