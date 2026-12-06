import { useMemo } from 'react';

import { createApiClient } from './api';
import { useAuth } from './auth';

export const useApi = () => {
  const { token, handleUnauthorized } = useAuth();
  return useMemo(
    () => createApiClient(() => token, handleUnauthorized),
    [handleUnauthorized, token],
  );
};
