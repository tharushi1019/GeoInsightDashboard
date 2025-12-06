import axios from "axios";
import { useAuth0 } from "@auth0/auth0-react"; // 

// Default axios instance (no hooks) → for static usage
const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || "http://localhost:5000/api",
});

// Always attach API key
api.interceptors.request.use(
  (config) => {
    config.headers["x-api-key"] = import.meta.env.VITE_BACKEND_API_KEY;
    return config;
  },
  (error) => Promise.reject(error)
);

// Custom hook (with OAuth + API key) → for authenticated calls
export const useApi = () => {
  const { getAccessTokenSilently } = useAuth0();

  const apiWithAuth = axios.create({
    baseURL: import.meta.env.VITE_API_URL || "http://localhost:5000/api",
  });

  apiWithAuth.interceptors.request.use(
    async (config) => {
      // Always add API key
      config.headers["x-api-key"] = import.meta.env.VITE_BACKEND_API_KEY;

      // Try to add OAuth2 token
      try {
        const token = await getAccessTokenSilently();
        if (token) {
          config.headers.Authorization = `Bearer ${token}`;
        }
      } catch (err) {
        console.log("No auth token available");
      }

      return config;
    },
    (error) => Promise.reject(error)
  );

  return apiWithAuth;
};

export default api;
