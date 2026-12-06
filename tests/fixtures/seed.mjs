// Test-only world for the functional suite: a few students with listings, stories and
// ratings, so that follow, rating, search and admin checks have something to work on.
// The app itself ships with no sample content; this file never becomes part of the build.
import fs from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname;
const image = (key) => 'data:image/jpeg;base64,' + fs.readFileSync(path.join(here, key + '.jpg')).toString('base64');

export function buildSeed(now = Date.now()) {
  const H = 3600000, D = 24 * H;
  const student = (id, fullName, className, username, daysAgo) => ({
    id, fullName, className, username,
    passwordHash: 'h$fixture-' + id,
    avatar: null, isAdmin: false, verified: false,
    following: ['u_admin'],                      // every student follows the admin
    verification: { status: 'none' },
    createdAt: now - daysAgo * D
  });
  const aline = student('u_aline', 'Aline Uwase', 'S5 MCE', 'aline', 40);
  const eric = student('u_eric', 'Eric Mugisha', 'Senior 3', 'eric.m', 34);
  const grace = student('u_grace', 'Grace Ingabire', 'S4 PCB', 'grace_i', 29);
  const kevin = student('u_kevin', 'Kevin Ndayisaba', 'S6 BCG', 'kevin', 22);
  const diane = student('u_diane', 'Diane Mukamana', 'Senior 2', 'diane', 15);
  const samuel = student('u_samuel', 'Samuel Habimana', 'S5 PCM', 'samuel', 9);

  aline.following.push(grace.id, diane.id);
  eric.following.push(aline.id, kevin.id);
  grace.following.push(aline.id, samuel.id);
  kevin.following.push(eric.id);
  diane.following.push(aline.id, grace.id);
  samuel.following.push(grace.id, kevin.id);

  grace.verified = true;
  grace.verification = { status: 'approved', method: 'MTN MoMo', reference: 'MP2510.2219.G77102', note: '', requestedAt: now - 6 * D, decidedAt: now - 5 * D };
  kevin.verification = { status: 'pending', method: 'Airtel Money', reference: 'AM2511.0934.K55210', note: 'Paid this morning', requestedAt: now - 3 * H };

  const product = (id, seller, title, price, discount, photo, hoursAgo) => ({
    id, sellerId: seller.id, title, price, discount, photo: image(photo), createdAt: now - hoursAgo * H
  });
  const products = [
    product('p_calc', aline, 'Scientific Calculator (FX-991)', 12000, 20, 'calc', 2),
    product('p_shoes', eric, 'Sports Sneakers — size 42', 18000, 0, 'sneakers', 5),
    product('p_books', grace, 'S4 PCB Textbooks (4 books)', 25000, 10, 'books', 9),
    product('p_bag', kevin, 'Waterproof School Backpack', 15000, 25, 'backpack', 14),
    product('p_geo', diane, 'Geometry Set + Graph Paper', 3500, 0, 'geometry', 20),
    product('p_head', samuel, 'Wireless Headphones', 30000, 15, 'headphones', 27),
    product('p_ball', aline, 'Football — barely used', 7000, 0, 'football', 38)
  ];

  const story = (id, user, photo, hoursAgo) => ({ id, userId: user.id, photo: image(photo), media: null, kind: 'image', createdAt: now - hoursAgo * H, viewedBy: [] });
  const stories = [
    story('s_campus', aline, 'story_campus', 1),
    story('s_note', eric, 'story_note', 3),
    story('s_study', grace, 'story_study', 6)
  ];

  let n = 0;
  const rate = (rater, seller, stars, daysAgo) => ({ id: 'r_seed_' + (++n), raterId: rater.id, sellerId: seller.id, stars, createdAt: now - daysAgo * D });
  const ratings = [
    rate(eric, aline, 5, 10), rate(grace, aline, 5, 8), rate(diane, aline, 4, 3),
    rate(aline, grace, 5, 12), rate(samuel, grace, 4, 4), rate(kevin, grace, 5, 2),
    rate(aline, eric, 4, 6), rate(kevin, eric, 5, 1),
    rate(grace, kevin, 5, 5),
    rate(aline, diane, 5, 2),
    rate(eric, samuel, 4, 3), rate(diane, samuel, 5, 1)
  ];

  return {
    version: 2,
    users: [aline, eric, grace, kevin, diane, samuel],
    products, stories, ratings,
    shorts: [], games: [], gameOrders: [], messages: [],
    currentUserId: null
  };
}
