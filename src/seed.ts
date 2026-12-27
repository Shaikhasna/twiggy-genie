
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { db } from "./db.js";

type Restaurant = {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
};

type Dish = {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
};

const datasetDirectory = join(
  process.cwd(),
  "data",
  "dataset"
);

function readJson<T>(filename: string): T {
  const path = join(datasetDirectory, filename);
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function seed(): void {
  const restaurants = readJson<Restaurant[]>("restaurants.json");
  const dishes = readJson<Dish[]>("dishes.json");

  if (restaurants.length !== 120 || dishes.length !== 3000) {
    throw new Error(
      `Unexpected dataset size: ${restaurants.length} restaurants, ` +
      `${dishes.length} dishes`
    );
  }

  const restaurantIds = new Set(restaurants.map((r) => r.id));
  const dishIds = new Set(dishes.map((d) => d.id));

  if (restaurantIds.size !== restaurants.length) {
    throw new Error("Duplicate restaurant IDs found");
  }

  if (dishIds.size !== dishes.length) {
    throw new Error("Duplicate dish IDs found");
  }

  for (const dish of dishes) {
    if (!restaurantIds.has(dish.restaurant_id)) {
      throw new Error(
        `Dish ${dish.id} references unknown restaurant ${dish.restaurant_id}`
      );
    }
  }

  const insertRestaurant = db.prepare(`
    INSERT INTO restaurants (
      id, name, city, cuisine, description,
      lat, lng, rating, open_hours, is_open, price_band
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      city = excluded.city,
      cuisine = excluded.cuisine,
      description = excluded.description,
      lat = excluded.lat,
      lng = excluded.lng,
      rating = excluded.rating,
      open_hours = excluded.open_hours,
      is_open = excluded.is_open,
      price_band = excluded.price_band
  `);

  const insertDish = db.prepare(`
    INSERT INTO dishes (
      id, restaurant_id, name, veg_type,
      jain_friendly, spice_level, allergens_json,
      price, prep_minutes, rating
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      restaurant_id = excluded.restaurant_id,
      name = excluded.name,
      veg_type = excluded.veg_type,
      jain_friendly = excluded.jain_friendly,
      spice_level = excluded.spice_level,
      allergens_json = excluded.allergens_json,
      price = excluded.price,
      prep_minutes = excluded.prep_minutes,
      rating = excluded.rating
  `);

  db.exec("BEGIN IMMEDIATE");

  try {
    for (const restaurant of restaurants) {
      insertRestaurant.run(
        restaurant.id,
        restaurant.name,
        restaurant.city,
        restaurant.cuisine,
        restaurant.description,
        restaurant.lat,
        restaurant.lng,
        restaurant.rating,
        restaurant.open_hours,
        Number(restaurant.is_open),
        restaurant.price_band
      );
    }

    for (const dish of dishes) {
      if (
        !Array.isArray(dish.allergens) ||
        !["veg", "egg", "nonveg"].includes(dish.veg_type)
      ) {
        throw new Error(`Invalid dish data: ${dish.id}`);
      }

      insertDish.run(
        dish.id,
        dish.restaurant_id,
        dish.name,
        dish.veg_type,
        Number(dish.jain_friendly),
        dish.spice_level,
        JSON.stringify(dish.allergens),
        dish.price,
        dish.prep_minutes,
        dish.rating
      );
    }

    const restaurantCount = (
      db.prepare("SELECT COUNT(*) AS count FROM restaurants").get() as {
        count: number;
      }
    ).count;

    const dishCount = (
      db.prepare("SELECT COUNT(*) AS count FROM dishes").get() as {
        count: number;
      }
    ).count;

    if (restaurantCount !== 120 || dishCount !== 3000) {
      throw new Error(
        `Unexpected database totals: ${restaurantCount} restaurants, ` +
        `${dishCount} dishes`
      );
    }

    const violations = db.prepare("PRAGMA foreign_key_check").all();

    if (violations.length > 0) {
      throw new Error("Foreign-key violations detected");
    }

    db.exec("COMMIT");

    console.log("Dataset seeded successfully.");
    console.log(`Restaurants: ${restaurantCount}`);
    console.log(`Dishes: ${dishCount}`);
    console.log("Foreign-key violations: 0");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}

seed();
