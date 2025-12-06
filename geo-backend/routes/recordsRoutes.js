const express = require("express");
const Record = require("../models/Record");
const axios = require("axios");
const { body, validationResult } = require("express-validator");

const router = express.Router();

// Middleware to check backend API key
const apiKeyMiddleware = (req, res, next) => {
  const apiKey = req.headers["x-api-key"];
  if (apiKey !== process.env.BACKEND_API_KEY) {
    return res.status(401).json({ message: "Invalid API key" });
  }
  next();
};

// Helper to extract user id from request (works with express-oauth2-jwt-bearer)
function getUserIdFromReq(req) {
  // common places where claims can be stored
  // req.auth.payload.sub  (newer versions)
  // req.auth.sub
  // req.user (some setups)
  try {
    if (req.auth && req.auth.payload && req.auth.payload.sub) return req.auth.payload.sub;
    if (req.auth && req.auth.sub) return req.auth.sub;
    if (req.user && req.user.sub) return req.user.sub;
  } catch (err) {
    // ignore
  }
  return null;
}

/**
 * POST /api/records
 * Save a snapshot record.
 * Requires:
 *  - valid x-api-key header (apiKeyMiddleware)
 *  - authenticated user (JWT applied at server level)
 */
router.post(
  "/",
  apiKeyMiddleware,
  // basic validation
  [
    body("country").notEmpty().withMessage("country is required"),
    // optional: you can add more checks for metadata, weather etc.
  ],
  async (req, res) => {
    // validate request body
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    try {
      const userId = getUserIdFromReq(req);
      if (!userId) {
        return res.status(401).json({ message: "Unauthorized: user not found in token" });
      }

      const bodyData = req.body || {};

      // Normalize airQuality to an array
      let airQualityArray = [];
      if (Array.isArray(bodyData.airQuality)) {
        airQualityArray = bodyData.airQuality;
      } else if (bodyData.airQuality) {
        // if single object provided convert to array
        airQualityArray = [bodyData.airQuality];
      }

      const recordData = {
        country: bodyData.country,
        userId,
        metadata: bodyData.metadata || {},
        weather: bodyData.weather || {},
        airQuality: airQualityArray,
        fetchedAt: bodyData.fetchedAt ? new Date(bodyData.fetchedAt) : new Date(),
      };

      const record = new Record(recordData);
      const saved = await record.save();
      return res.status(201).json(saved);
    } catch (err) {
      console.error("Create record error:", err);
      return res.status(500).json({ message: "Failed to save record" });
    }
  }
);

/**
 * GET /api/records
 * Return saved records for the authenticated user (newest first)
 */
router.get("/", apiKeyMiddleware, async (req, res) => {
  try {
    const userId = getUserIdFromReq(req);
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized: user not found in token" });
    }

    const records = await Record.find({ userId }).sort({ createdAt: -1 });
    return res.json(records);
  } catch (err) {
    console.error("Fetch records error:", err);
    return res.status(500).json({ message: "Failed to fetch records" });
  }
});

/**
 * GET /api/records/stats
 * Return basic stats for the authenticated user
 */
router.get("/stats", apiKeyMiddleware, async (req, res) => {
  try {
    const userId = getUserIdFromReq(req);
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized: user not found in token" });
    }

    const totalRecords = await Record.countDocuments({ userId });
    const uniqueCountries = await Record.distinct("country", { userId });

    return res.json({
      totalRecords,
      uniqueCountriesCount: uniqueCountries.length,
    });
  } catch (err) {
    console.error("Stats fetch error:", err);
    return res.status(500).json({ message: "Failed to fetch statistics" });
  }
});

/**
 * DELETE /api/records/:id
 * Delete a record if it belongs to the authenticated user
 */
router.delete("/:id", apiKeyMiddleware, async (req, res) => {
  try {
    const userId = getUserIdFromReq(req);
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized: user not found in token" });
    }

    const record = await Record.findById(req.params.id);
    if (!record) return res.status(404).json({ message: "Record not found" });
    if (record.userId !== userId) return res.status(403).json({ message: "Forbidden: not your record" });

    await record.deleteOne();
    return res.json({ message: "Record deleted successfully" });
  } catch (err) {
    console.error("Delete record error:", err);
    return res.status(500).json({ message: "Failed to delete record" });
  }
});

/**
 * GET /api/records/geo/airquality
 * Proxy endpoint to OpenAQ v3 to fetch measurements by city (and optional country/parameter).
 * This endpoint requires x-api-key and authentication.
 */
router.get("/geo/airquality", apiKeyMiddleware, async (req, res) => {
  try {
    const { city, country, parameter } = req.query;
    if (!city) {
      return res.status(400).json({ message: "City is required" });
    }

    // Step 1: Fetch locations for the city
    let locationsUrl = `https://api.openaq.org/v3/locations?city=${encodeURIComponent(city)}`;
    if (country) locationsUrl += `&country=${encodeURIComponent(country)}`;

    // use timeout to avoid hanging
    const locResponse = await axios.get(locationsUrl, { timeout: 7000 });
    const locations = locResponse.data && locResponse.data.results ? locResponse.data.results : [];

    if (!locations.length) {
      throw new Error("No locations found for this city");
    }

    // Step 2: choose location (prefer one matching parameter if requested)
    let loc = locations[0];
    if (parameter) {
      const found = locations.find((l) => Array.isArray(l.parameters) && l.parameters.some((p) => p.parameter === parameter));
      if (found) loc = found;
    }

    // Step 3: fetch latest measurements for chosen location
    const measurementsUrl = `https://api.openaq.org/v3/measurements?location_id=${loc.id}&limit=5&sort=desc`;
    const measResponse = await axios.get(measurementsUrl, { timeout: 7000 });
    const measurements = measResponse.data && measResponse.data.results ? measResponse.data.results : [];

    if (!measurements.length) {
      throw new Error("No air quality measurements found for this location");
    }

    // Map numeric value to human-readable status
    const getStatusFromValue = (val) => {
      if (val <= 50) return "Good";
      if (val <= 100) return "Moderate";
      if (val <= 150) return "Unhealthy for sensitive";
      if (val <= 200) return "Unhealthy";
      if (val <= 300) return "Very unhealthy";
      return "Hazardous";
    };

    const results = measurements.map((m) => ({
      parameter: m.parameter,
      value: m.value,
      unit: m.unit,
      status: getStatusFromValue(m.value),
      measuredAt: m.date && m.date.utc ? m.date.utc : undefined,
      locationName: loc.name || loc.location,
    }));

    return res.json({ results, fallback: false });
  } catch (err) {
    console.error("Air quality endpoint error:", err.message || err);

    // Fallback mock data if external API fails
    const fallbackMeasurements = ["PM2.5", "PM10", "NO2"];
    const results = fallbackMeasurements.map((param) => {
      const val = Math.floor(Math.random() * 150) + 20;
      const getStatus = (v) => {
        if (v <= 50) return "Good";
        if (v <= 100) return "Moderate";
        if (v <= 150) return "Unhealthy for sensitive";
        if (v <= 200) return "Unhealthy";
        if (v <= 300) return "Very unhealthy";
        return "Hazardous";
      };
      return {
        parameter: param,
        value: val,
        unit: "µg/m³",
        status: getStatus(val),
      };
    });

    return res.json({
      results,
      fallback: true,
      message: "Fallback values used due to upstream API error",
    });
  }
});

module.exports = router;
