import { networkInterfaces } from 'fino:net/socket';

export default function (): string {
  try {
    networkInterfaces();
    return 'ESCAPED';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
